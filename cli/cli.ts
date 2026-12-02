#!/usr/bin/env node
/* eslint-disable no-console */
import { Command } from 'commander'
import { build, dev, preview, sync } from 'astro'
import {
  precomputeExamplesByPath,
  writePrecomputedExamplesCache,
} from './precomputeExamplesByPath.js'
import { dirname, join, resolve } from 'path'
import {
  createCollectionContent,
  resolveContentEntryGlob,
} from './createCollectionContent.js'
import { setFsRootDir } from './setFsRootDir.js'
import { createConfigFile } from './createConfigFile.js'
import { updatePackageFile } from './updatePackageFile.js'
import { DocsConfig, getConfig } from './getConfig.js'
import { symLinkConfig } from './symLinkConfig.js'
import {
  buildPackagePropsData,
  buildPropsData,
} from './buildPropsData.js'
import { hasFile } from './hasFile.js'
import { convertToMDX } from './convertToMDX.js'
import { mkdir, copyFile, readFile } from 'fs/promises'
import { fileURLToPath } from 'url'

const currentDir = process.cwd()
const config = await getConfig(`${currentDir}/pf-docs.config.mjs`)

if (!config) {
  console.error(
    'No config found, please run the `setup` command or manually create a pf-docs.config.mjs file',
  )
  process.exit(1)
}

let astroRoot = ''

try {
  astroRoot = import.meta
    .resolve('@patternfly/patternfly-doc-core')
    .replace('dist/cli/cli.js', '')
    .replace('file://', '')
} catch (e: any) {
  if (e.code === 'ERR_MODULE_NOT_FOUND') {
    // When running from the doc-core package itself (e.g. via portal: link),
    // derive astroRoot from the CLI's own location (dist/cli/cli.js)
    const cliDir = dirname(fileURLToPath(import.meta.url))
    astroRoot = resolve(cliDir, '..', '..')
    console.log('Resolved astroRoot from CLI location:', astroRoot)
  } else {
    console.error('Error resolving astroRoot', e)
  }
}

const absoluteOutputDir = resolve(currentDir, config.outputDir)

await mkdir(absoluteOutputDir, { recursive: true })

/**
 * Generates the Astro content collections that back the docs site from the
 * markdown sources configured in pf-docs.config.mjs.
 */
async function updateContent(program: Command) {
  const { verbose } = program.opts()
  if (!config) {
    console.error(
      'No config found, please run the `setup` command or manually create a pf-docs.config.mjs file',
    )
    return config
  }
  if (verbose) {
    console.log('Verbose mode enabled')
  }

  await createCollectionContent(
    astroRoot,
    `${currentDir}/pf-docs.config.mjs`,
    verbose,
  )
}

/**
 * Generates the props data (props.json) for documented React components,
 * either because the --props flag was passed or because a caller forced it.
 */
async function generateProps(program: Command, forceProps: boolean = false) {
  const { verbose, props } = program.opts()
  const { repoRoot } = config
  const rootDir = repoRoot ? resolve(currentDir, repoRoot) : currentDir

  if (!props && !forceProps) {
    return
  }

  if (verbose) {
    console.log('Verbose mode enabled')
  }

  await buildPropsData(rootDir, `${currentDir}/pf-docs.config.mjs`, verbose)
}

/**
 * Converts the configured Markdown content to MDX ahead of the Astro build
 * so it can be loaded by the content collections.
 */
async function transformMDContentToMDX(verbose = false) {
  if (!config.content) {
    return
  }

  const repoRootDir = config.repoRoot
    ? resolve(currentDir, config.repoRoot)
    : currentDir

  await Promise.all(
    config.content.map(async (contentObj) => {
      const globPath = resolveContentEntryGlob(
        contentObj,
        currentDir,
        repoRootDir,
        verbose,
      )

      if (!globPath) {
        throw new Error(
          `Unable to resolve documentation content "${contentObj.name}". ` +
            'Check its base or packageName configuration.',
        )
      }

      await convertToMDX(globPath)
    }),
  )
}

/**
 * Runs the full docs build: content collections, MDX conversion, props data,
 * the Astro build, and copies the emitted API index to the root output
 * directory for publication with the package.
 */
async function buildProject(program: Command): Promise<DocsConfig | undefined> {
  const { verbose, apiOnly } = program.opts()

  if (apiOnly) {
    process.env.PF_API_ONLY = 'true'
  }

  if (!config) {
    console.error(
      'No config found, please run the `setup` command or manually create a pf-docs.config.mjs file',
    )
    return config
  }

  if (!config.outputDir) {
    console.error(
      "No outputDir found in config file, an output directory must be defined in your config file e.g. 'dist'",
    )
    return config
  }
  await updateContent(program)
  await transformMDContentToMDX(verbose)
  await generateProps(program, true)

  process.env.PF_DOCS_ROOT = currentDir
  process.env.PF_DOCS_REQUIRE_PRECOMPUTED_EXAMPLES = 'true'
  await writePrecomputedExamplesCache(
    absoluteOutputDir,
    await precomputeExamplesByPath(config, currentDir, astroRoot),
  )

  const docsOutputDir = join(absoluteOutputDir, 'docs')

  await build({
    root: astroRoot,
    outDir: docsOutputDir,
  })
  await copyFile(
    join(docsOutputDir, 'client', 'apiIndex.json'),
    join(absoluteOutputDir, 'apiIndex.json'),
  )

  return config
}

/**
 * Sanitizes an npm package name (e.g. "@scope/package") into a valid
 * Cloudflare Workers name.
 */
const toWorkerName = (name: string) =>
  name.replace(/^@/, '').toLowerCase().replace(/[^a-z0-9-]/g, '-')

/**
 * Resolves the Workers name to deploy under. A consumer that customizes the
 * wrangler configuration has that name merged into the generated config, and
 * it wins. Otherwise the generated config carries a doc-core name (from the
 * wrangler config bundled with this package, or the adapter's package-name
 * default), which every consumer would share, so fall back to the consumer's
 * own package name to keep each deployment on its own worker.
 */
async function getDeployName(serverDir: string): Promise<string | undefined> {
  // When the CLI runs from the doc-core repo itself, its wrangler
  // configuration is the explicit source of truth for the worker name.
  if (resolve(currentDir) === resolve(astroRoot)) {
    return undefined
  }

  const generated = JSON.parse(
    await readFile(join(serverDir, 'wrangler.json'), 'utf8'),
  )

  // Names that indicate no consumer-provided wrangler configuration was
  // merged into the generated config: doc-core's own configured worker name
  // and the adapter's package-name default used when no config exists.
  const docCoreNames = new Set<string>()
  try {
    const docCoreConfig = JSON.parse(
      await readFile(join(astroRoot, 'wrangler.jsonc'), 'utf8'),
    )
    if (docCoreConfig.name) {
      docCoreNames.add(docCoreConfig.name)
    }
  } catch {
    // doc-core wrangler config unreadable
  }
  try {
    docCoreNames.add(
      toWorkerName(
        JSON.parse(await readFile(join(astroRoot, 'package.json'), 'utf8'))
          .name,
      ),
    )
  } catch {
    // doc-core package.json unreadable
  }

  if (generated.name && !docCoreNames.has(generated.name)) {
    return undefined
  }

  try {
    return toWorkerName(
      JSON.parse(await readFile(join(currentDir, 'package.json'), 'utf8'))
        .name,
    )
  } catch {
    return undefined
  }
}

/**
 * Resolves the JavaScript entrypoint of the locally installed Wrangler so it
 * can be launched with the current Node executable, which works on every
 * platform without relying on bin shims or a shell. Returns undefined when
 * Wrangler cannot be resolved from this install.
 */
async function getWranglerEntry(): Promise<string | undefined> {
  try {
    const pkgPath = fileURLToPath(
      import.meta.resolve('wrangler/package.json'),
    )
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler
    if (bin) {
      return join(dirname(pkgPath), bin)
    }
  } catch {
    // Wrangler not resolvable from this install
  }
  return undefined
}

/**
 * Deploys the built docs to Cloudflare Workers.
 *
 * The Cloudflare adapter generates a self-contained wrangler.json next to
 * the built worker (merged with any consumer wrangler settings). Wrangler is
 * pointed at it explicitly, since running from the consumer root without a
 * redirect would leave Wrangler unable to discover the configuration.
 */
async function deploy(program: Command) {
  const { verbose, dryRun } = program.opts()

  if (verbose) {
    console.log('Starting Cloudflare deployment...')
  }

  if (dryRun) {
    console.log('Dry run mode enabled, skipping deployment')
    return
  }

  const serverDir = join(absoluteOutputDir, 'docs', 'server')
  const generatedConfig = join(serverDir, 'wrangler.json')

  if (!(await hasFile(generatedConfig))) {
    console.error(
      'No build output found, please run the `build` command before deploying',
    )
    process.exit(1)
  }

  try {
    // Deploy using Wrangler. The JavaScript entrypoint is launched with the
    // current Node executable because bin shims cannot be spawned without a
    // shell on Windows, while a shell would split arguments containing
    // spaces. The argument array preserves those paths.
    const { execFileSync } = await import('child_process')

    const workerName = await getDeployName(serverDir)
    const deployArgs = ['deploy', '--config', generatedConfig]
    if (workerName) {
      deployArgs.push('--name', workerName)
    }

    const wranglerEntry = await getWranglerEntry()
    if (wranglerEntry) {
      execFileSync(process.execPath, [wranglerEntry, ...deployArgs], {
        stdio: 'inherit',
        cwd: currentDir,
      })
    } else {
      // Fall back to the wrangler bin on PATH
      execFileSync('wrangler', deployArgs, {
        stdio: 'inherit',
        cwd: currentDir,
      })
    }

    console.log('Successfully deployed to Cloudflare Workers!')
  } catch (error) {
    console.error('Deployment failed:', error)
    process.exit(1)
  }
}

const program = new Command()
program.name('pf-doc-core')

program.option('--verbose', 'verbose mode', false)
program.option('--props', 'generate props data', false)
program.option('--dry-run', 'dry run mode', false)
program.option('--api-only', 'only build API and component pages, skip standalone content pages', false)

program.command('setup').action(async () => {
  await Promise.all([
    updatePackageFile(astroRoot, currentDir),
    createConfigFile(astroRoot, currentDir),
  ])

  console.log(
    '\nSetup complete, next install dependencies with your package manager of choice and then run the `init:docs` script',
  )
})

program.command('init').action(async () => {
  await setFsRootDir(astroRoot, currentDir)
  await symLinkConfig(astroRoot, currentDir)
  console.log(
    '\nInitialization complete, next update your pf-docs.config.mjs file and then run the `start` script to start the dev server',
  )
})

program.command('start').action(async () => {
  const { apiOnly, verbose } = program.opts()
  if (apiOnly) {
    process.env.PF_API_ONLY = 'true'
  }
  process.env.PF_DOCS_ROOT = currentDir
  await updateContent(program)
  await transformMDContentToMDX(verbose)

  // if a props file hasn't been generated yet, but the consumer has propsData, it will cause a runtime error so to
  // prevent that we're just creating a props file regardless of what they say if one doesn't exist yet
  const hasPropsFile = await hasFile(join(absoluteOutputDir, 'props.json'))
  await generateProps(program, !hasPropsFile)
  dev({ mode: 'development', root: astroRoot })
})

program.command('build').action(async () => {
  await buildProject(program)
})

program.command('generate-props').action(async () => {
  await generateProps(program, true)
  console.log('\nProps data generated')
})

program
  .command('generate-package-props')
  .argument('[outputFile]', 'package metadata output path', 'schema/props.json')
  .action(async (outputFile: string) => {
    const { verbose } = program.opts()
    const { repoRoot } = config
    const rootDir = repoRoot ? resolve(currentDir, repoRoot) : currentDir

    await buildPackagePropsData({
      rootDir,
      configFile: `${currentDir}/pf-docs.config.mjs`,
      outputFile,
      verbose,
    })

    console.log(`\nPackage props data generated at ${outputFile}`)
  })

program.command('serve').action(async () => {
  await updateContent(program)
  preview({ root: astroRoot })
})

program.command('sync').action(async () => {
  sync({ root: astroRoot })
})

program
  .command('convert-to-mdx')
  .argument('<globPath>', 'The glob path to the files to convert')
  .action(async (globPath: string) => {
    await convertToMDX(globPath)
  })

program.command('deploy').action(async () => {
  await deploy(program)
})

program.parse(process.argv)
