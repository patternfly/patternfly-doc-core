"""Offline regression tests for the UIE-generated Langfuse bridge."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "langfuse_post_run", Path(__file__).with_name("langfuse-post-run.py")
)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class LangfuseBridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name) / "fullsend-review"
        self.directory.mkdir()
        self.path = self.directory / "run-telemetry.jsonl"
        self.context = {
            "github.repository": "patternfly/patternfly-doc-core",
            "github.run_id": "123",
            "cost_center": "676",
            "project_key": "FELT",
            "team": "Felt Platform",
        }
        self.span = {
            "traceId": "1" * 32,
            "spanId": "2" * 16,
            "name": "agent:review",
            "startTimeUnixNano": "100",
            "endTimeUnixNano": "200",
            "attributes": bridge.otlp_attributes({
                "gen_ai.operation.name": "invoke_agent",
                "gen_ai.request.model": "google-vertex/gemini-3.8-flash",
                "gen_ai.usage.input_tokens": 15,
                "gen_ai.usage.output_tokens": 5,
                "gen_ai.prompt": "PRIVATE_PROMPT",
                "gen_ai.completion": "PRIVATE_RESPONSE",
                "tool.output": "PRIVATE_TOOL_OUTPUT",
            }),
        }
        self.environment = patch.dict("os.environ", {}, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)

    def write_spans(self, *spans):
        self.path.write_text(json.dumps({"resourceSpans": [{
            "scopeSpans": [{"spans": spans}],
        }]}), encoding="utf-8")

    def generation(self):
        payload = bridge.build_payload(self.path, self.context)
        return payload, payload["resourceSpans"][0]["scopeSpans"][0]["spans"]

    def test_generation_preserves_attribution_not_prompt_response_or_tool_output(self):
        self.write_spans(self.span)
        payload, spans = self.generation()
        self.assertEqual(len(spans), 1)
        attrs = bridge.attributes(spans[0]["attributes"])
        self.assertEqual(attrs["cost_center"], "676")
        self.assertEqual(attrs["team"], "Felt Platform")
        self.assertEqual(attrs["langfuse.trace.metadata.project_key"], "FELT")
        self.assertEqual(attrs["langfuse.trace.metadata.team"], "Felt Platform")
        self.assertEqual(attrs["langfuse.observation.metadata.project_key"], "FELT")
        self.assertEqual(attrs["github.repository"], "patternfly/patternfly-doc-core")
        self.assertEqual(attrs["gen_ai.request.model"], "gemini-3.8-flash")
        self.assertEqual(attrs["gen_ai.usage.input_tokens"], "15")
        self.assertEqual(attrs["gen_ai.usage.output_tokens"], "5")
        for private in ("PRIVATE_PROMPT", "PRIVATE_RESPONSE", "PRIVATE_TOOL_OUTPUT"):
            self.assertNotIn(private, json.dumps(payload))
        self.assertEqual(spans, self.generation()[1])  # Stable generation IDs.

    def test_repository_team_fallback_is_decoded_from_resource_attributes(self):
        env = {"OTEL_RESOURCE_ATTRIBUTES": "project_key=FELT,team=Felt%20Platform,cost_center=676"}
        self.assertEqual(bridge.resolve_jira_runtime_team(env=env), "Felt Platform")

    def test_jira_issue_team_overrides_repository_fallback(self):
        event = {"fields": {"customfield_10001": {"name": "Felt Design"}}}
        self.assertEqual(
            bridge.resolve_jira_runtime_team(event=event, env={}, context=self.context),
            "Felt Design",
        )

    def test_precise_metrics_cost_is_preferred(self):
        self.write_spans(self.span)
        self.path.with_name("metrics.json").write_text(json.dumps({
            "total_cost_usd": 0.01234567,
            "token_usage": {"cache_read": 7, "reasoning": 3},
        }))
        attrs = bridge.attributes(self.generation()[1][0]["attributes"])
        self.assertEqual(attrs["fullsend.cost_usd"], 0.01234567)
        self.assertEqual(attrs["gen_ai.usage.cache_read.input_tokens"], "7")
        self.assertEqual(attrs["gen_ai.usage.reasoning.output_tokens"], "3")

    def test_native_generation_is_not_duplicated(self):
        child = dict(self.span, spanId="3" * 16, parentSpanId=self.span["spanId"],
                     attributes=bridge.otlp_attributes({"langfuse.observation.type": "generation"}))
        self.write_spans(self.span, child)
        self.assertEqual(self.generation()[1], [])

    def test_no_model_is_invented(self):
        self.span["attributes"] = []
        self.write_spans(self.span)
        self.assertEqual(self.generation()[1], [])

    def test_invalid_trace_identity_is_rejected(self):
        self.span["traceId"] = "not-a-trace-id"
        self.write_spans(self.span)
        with self.assertRaises(ValueError):
            self.generation()

    def test_invalid_usage_is_rejected(self):
        for value in (-1, float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                bridge.number(value)

    def test_verification_requires_valid_trace_and_cost_center(self):
        with self.assertRaises(ValueError):
            bridge.verification_payload("bad", self.context)
        with self.assertRaises(ValueError):
            bridge.verification_payload("a" * 32, {})
        payload = bridge.verification_payload("A" * 32, self.context)
        span = payload["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
        self.assertEqual(span["traceId"], "a" * 32)
        self.assertEqual(bridge.attributes(span["attributes"])["cost_center"], "676")

    def test_credentials_are_decoded_and_redirects_disabled(self):
        headers = bridge.resolve_auth_headers({
            "OTEL_EXPORTER_OTLP_TRACES_HEADERS": "Authorization=Basic%20TEST_ONLY",
        })
        self.assertEqual(headers["Authorization"], "Basic TEST_ONLY")
        self.assertEqual(headers["x-langfuse-ingestion-version"], "4")
        self.assertIsNone(bridge._NoRedirect().redirect_request(None, None, None, None, None, None))

    def test_unsafe_export_endpoints_are_rejected(self):
        for endpoint in ("http://example.com/traces", "https://user:password@example.com/traces",
                         "https://example.com/traces?token=secret", "https://example.com/traces#fragment"):
            with self.subTest(endpoint=endpoint), self.assertRaises(ValueError):
                bridge._validate_endpoint_url(endpoint)

    def test_scores_are_deterministic_and_dry_run_never_posts(self):
        self.path.with_name("eval-measurements.jsonl").write_text(json.dumps({
            "trace_id": "1" * 32, "name": "review_quality", "version": "v1",
            "value": 1, "label": "pass", "explanation": "Synthetic test measurement",
        }) + "\n")
        dump = self.directory / "scores.json"
        env = {"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://example.com/api/public/otel/v1/traces",
               "UIE_FULLSEND_LANGFUSE_SCORES_DUMP_FILE": str(dump)}
        with patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("Unexpected network")):
            self.assertEqual(bridge.sync_eval_measurements(self.directory, env, self.context, dry_run=True), 2)
            first = dump.read_text()
            self.assertEqual(bridge.sync_eval_measurements(self.directory, env, self.context, dry_run=True), 2)
            self.assertEqual(dump.read_text(), first)
        self.assertEqual(json.loads(first)[0]["value"], 1)


if __name__ == "__main__":
    unittest.main()
