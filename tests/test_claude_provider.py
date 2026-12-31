import asyncio
import json
from types import SimpleNamespace
from typing import Any

import anthropic
import httpx
import httpx2
import pytest
from anthropic import Anthropic

from llm.core.types import LLMInput, Message, Role, ToolCall, ToolDefinition
from llm.providers.claude import ClaudeProvider, _needs_explicit_adaptive_thinking
from llm.tools.executor import ReActAgent, ToolExecutor, ToolRegistry

# The HTTP library the installed SDK builds on: 0.x uses httpx, 1.0 onward
# httpx2. pyproject allows both generations, so the transport must match.
http = httpx2 if int(anthropic.__version__.split(".")[0]) >= 1 else httpx


class FakeMessages:
    def __init__(self, response: SimpleNamespace) -> None:
        self.response = response
        self.last_params: dict[str, Any] = {}

    def create(self, **params: object) -> SimpleNamespace:
        self.last_params = dict(params)
        return self.response


class FakeClient:
    def __init__(self, response: SimpleNamespace) -> None:
        self.messages = FakeMessages(response)
        self.api_key = "test-key"


def make_provider(response: SimpleNamespace) -> ClaudeProvider:
    provider = ClaudeProvider(api_key="test-key")
    provider.client = FakeClient(response)
    return provider


def make_response(content: list[SimpleNamespace], stop_reason: str = "tool_use") -> SimpleNamespace:
    return SimpleNamespace(
        content=content,
        model="claude-test",
        usage=SimpleNamespace(input_tokens=3, output_tokens=5),
        stop_reason=stop_reason,
    )


@pytest.mark.unit
@pytest.mark.parametrize(
    ("default_model", "request_model", "expected_model"),
    [
        (None, None, "claude-sonnet-5-5"),
        (None, "claude-haiku-5-5", "claude-haiku-5-5"),
        ("claude-haiku-5-5", None, "claude-haiku-5-5"),
        ("claude-opus-5-5", None, "claude-opus-5-5"),
        ("claude-haiku-5-5", "claude-opus-5-5", "claude-opus-5-5"),
        ("claude-sonnet-4-6", None, "claude-sonnet-4-6"),
        (None, "claude-opus-4-8", "claude-opus-4-8"),
    ],
)
def test_generate_respects_configured_default_and_request_model(
    default_model: str | None, request_model: str | None, expected_model: str
) -> None:
    provider_options = {"api_key": "test-key"}
    if default_model is not None:
        provider_options["default_model"] = default_model
    provider = ClaudeProvider(**provider_options)
    client = FakeClient(make_response([SimpleNamespace(type="text", text="ok")]))
    provider.client = client
    expected_default = default_model or "claude-sonnet-5-5"

    assert provider.get_default_model() == expected_default

    provider.generate(
        LLMInput(messages=[Message(role=Role.USER, content="Hi")], model=request_model)
    )

    assert client.messages.last_params["model"] == expected_model
    assert provider.get_default_model() == expected_default


def _message_json(model: str) -> dict[str, Any]:
    return {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": "ok"}],
        "stop_reason": "end_turn",
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 1},
    }


@pytest.mark.unit
@pytest.mark.parametrize(
    ("model", "expected_thinking"),
    [
        (None, {"type": "adaptive"}),
        ("claude-opus-5-5", {"type": "adaptive"}),
        ("claude-sonnet-5-5", {"type": "adaptive"}),
        ("claude-haiku-5-5", {"type": "adaptive"}),
        ("claude-opus-4-8", {"type": "adaptive"}),
        ("claude-sonnet-4-6", None),
        ("claude-haiku-4-5", None),
    ],
)
@pytest.mark.parametrize("temperature", [1.0, 0.2])
def test_generate_sends_a_request_the_installed_sdk_accepts(
    model: str | None, expected_thinking: dict[str, str] | None, temperature: float
) -> None:
    # The real SDK validates both keywords and request serialization. Its 1.x
    # generation removes the keyword but retains the legacy API default.
    requests: list[Any] = []

    def handler(request: Any) -> Any:
        requests.append(request)
        return http.Response(200, json=_message_json(json.loads(request.content)["model"]))

    http_client = http.Client(transport=http.MockTransport(handler))
    provider = ClaudeProvider(api_key="test-key")
    provider.client = Anthropic(api_key="test-key", max_retries=0, http_client=http_client)

    legacy_sampling = int(anthropic.__version__.split(".")[0]) < 2 and expected_thinking is None
    try:
        if temperature != 1.0 and not legacy_sampling:
            with pytest.raises(ValueError, match="does not support temperature"):
                provider.generate(
                    LLMInput(messages=[Message(role=Role.USER, content="hi")], model=model, temperature=temperature)
                )
            assert not requests, "unsupported controls must fail before sending a request"
            return
        output = provider.generate(
            LLMInput(
                messages=[Message(role=Role.USER, content="hi")],
                model=model,
                temperature=temperature,
            )
        )
    finally:
        http_client.close()

    assert output.content == "ok"
    assert len(requests) == 1
    body = json.loads(requests[0].content)
    assert body["model"] == (model or "claude-sonnet-5-5")
    assert body.get("temperature") == (temperature if legacy_sampling else None)
    assert not {"top_p", "top_k"} & body.keys()
    assert body.get("thinking") == expected_thinking
    assert "budget_tokens" not in json.dumps(body)


@pytest.mark.unit
def test_list_models_pins_the_current_lineup() -> None:
    provider = ClaudeProvider(api_key="test-key")

    catalog = {
        model.name: (model.max_tokens, model.context_window, model.supports_tools, model.supports_vision)
        for model in provider.list_models()
    }

    assert catalog == {
        "claude-opus-5-5": (128_000, 1_000_000, True, True),
        "claude-sonnet-5-5": (128_000, 1_000_000, True, True),
        "claude-haiku-5-5": (128_000, 1_000_000, True, True),
    }
    assert provider.get_default_model() in catalog


@pytest.mark.unit
@pytest.mark.parametrize(
    ("model", "expected"),
    [
        ("claude-opus-5-5", True),
        ("claude-sonnet-5-5", True),
        ("claude-haiku-5-5", True),
        ("claude-opus-5", True),
        ("claude-sonnet-5", True),
        ("claude-fable-5-1", True),
        ("claude-opus-4-8", True),
        ("claude-opus-4-7", True),
        ("anthropic.claude-opus-5-5", True),
        ("claude-opus-4-6", False),
        ("claude-sonnet-4-6", False),
        ("claude-haiku-4-5", False),
        ("claude-haiku-4-5-20251001", False),
        ("claude-opus-4-5-20251101", False),
        ("claude-opus-4-20250514", False),
        ("claude-3-5-sonnet-latest", False),
        ("custom-model", False),
    ],
)
def test_explicit_adaptive_thinking_follows_model_version(model: str, expected: bool) -> None:
    assert _needs_explicit_adaptive_thinking(model) is expected


@pytest.mark.unit
def test_generate_collects_text_and_tool_use_blocks() -> None:
    provider = make_provider(
        make_response(
            [
                SimpleNamespace(type="text", text="I will search. "),
                SimpleNamespace(type="tool_use", id="toolu_1", name="search", input={"query": "claude"}),
                SimpleNamespace(type="text", text="Done."),
            ]
        )
    )

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="Search")]))

    assert output.content == "I will search. Done."
    assert output.tool_calls is not None
    assert len(output.tool_calls) == 1
    assert output.tool_calls[0].id == "toolu_1"
    assert output.tool_calls[0].name == "search"
    assert output.tool_calls[0].arguments == {"query": "claude"}


@pytest.mark.unit
def test_generate_collects_multiple_tool_use_blocks() -> None:
    provider = make_provider(
        make_response(
            [
                SimpleNamespace(type="tool_use", id="toolu_1", name="search", input={"query": "claude"}),
                SimpleNamespace(
                    type="tool_use",
                    id="toolu_2",
                    name="read",
                    input=SimpleNamespace(path="README.md"),
                ),
            ]
        )
    )

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="Use tools")]))

    assert output.content == ""
    assert [call.id for call in output.tool_calls or []] == ["toolu_1", "toolu_2"]
    assert (output.tool_calls or [])[1].arguments == {"path": "README.md"}


@pytest.mark.unit
def test_generate_copies_tool_use_dict_arguments() -> None:
    raw_arguments: dict[str, Any] = {"query": "claude"}
    provider = make_provider(
        make_response(
            [SimpleNamespace(type="tool_use", id="toolu_1", name="search", input=raw_arguments)]
        )
    )

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="Use tools")]))
    raw_arguments["query"] = "mutated"

    assert (output.tool_calls or [])[0].arguments == {"query": "claude"}


@pytest.mark.unit
def test_generate_text_only_has_no_tool_calls() -> None:
    provider = make_provider(
        make_response(
            [SimpleNamespace(type="text", text="Hello.")],
            stop_reason="end_turn",
        )
    )

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="Hi")]))

    assert output.content == "Hello."
    assert output.tool_calls is None


@pytest.mark.unit
def test_generate_rejects_structured_system_content() -> None:
    provider = make_provider(make_response([]))

    with pytest.raises(TypeError, match="System messages must contain text"):
        provider.generate(
            LLMInput(
                messages=[
                    Message(
                        role=Role.SYSTEM,
                        content=[{"type": "text", "text": "Rules"}],
                    )
                ]
            )
        )


@pytest.mark.unit
def test_generate_does_not_pass_cache_control_as_top_level_param() -> None:
    # cache_control is a per-content-block field on the Anthropic Messages API,
    # not a top-level parameter. Passing it at the top level raises TypeError
    # in the Anthropic Python SDK (or a 400 from the API).
    provider = make_provider(make_response([SimpleNamespace(type="text", text="ok")]))

    provider.generate(
        LLMInput(
            messages=[
                Message(role=Role.SYSTEM, content="system prompt"),
                Message(role=Role.USER, content="hi"),
            ]
        )
    )

    params = provider.client.messages.last_params
    assert "cache_control" not in params

    # When a system prompt is present, cache_control should ride on the last
    # system content block so ephemeral prompt caching still works.
    system = params.get("system")
    assert isinstance(system, list), "system should be sent as a list of content blocks"
    assert system, "system content-block list should not be empty"
    assert system[-1].get("cache_control") == {"type": "ephemeral"}


@pytest.mark.unit
def test_generate_without_system_does_not_set_system_or_cache_control() -> None:
    provider = make_provider(make_response([SimpleNamespace(type="text", text="ok")]))

    provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    params = provider.client.messages.last_params
    assert "cache_control" not in params
    assert "system" not in params


@pytest.mark.unit
@pytest.mark.parametrize("header_name", ["anthropic-version", "Anthropic-Version"])
@pytest.mark.parametrize("api_version", ["2023-06-01", "2026-10-21"])
def test_temperature_follows_the_selected_api_version(api_version: str, header_name: str) -> None:
    requests: list[Any] = []

    def handler(request: Any) -> Any:
        requests.append(request)
        return http.Response(200, json=_message_json("claude-sonnet-4-6"))

    http_client = http.Client(transport=http.MockTransport(handler))
    provider = ClaudeProvider(api_key="test-key")
    provider.client = Anthropic(
        api_key="test-key", http_client=http_client,
        default_headers={header_name: api_version},
    )
    request = LLMInput(
        model="claude-sonnet-4-6", messages=[Message(role=Role.USER, content="hi")],
        temperature=0.2,
    )
    try:
        if api_version == "2026-10-21":
            with pytest.raises(ValueError, match="does not support temperature"):
                provider.generate(request)
            assert not requests
        else:
            assert provider.generate(request).content == "ok"
            assert len(requests) == 1
            # SDK 0.x also sends its own default when the caller spells the name differently.
            assert requests[0].headers.get_list("anthropic-version")[-1] == api_version
            assert json.loads(requests[0].content)["temperature"] == 0.2
    finally:
        http_client.close()


@pytest.mark.unit
@pytest.mark.skipif(
    int(anthropic.__version__.split(".")[0]) < 1,
    reason="SDK 0.x preserves duplicate version headers",
)
@pytest.mark.parametrize("legacy_last", [True, False])
@pytest.mark.parametrize("use_environment", [True, False])
def test_competing_version_header_spellings_follow_sdk_precedence(
    monkeypatch: pytest.MonkeyPatch, legacy_last: bool, use_environment: bool,
) -> None:
    versions = ["2026-10-21", "2023-06-01"] if legacy_last else ["2023-06-01", "2026-10-21"]
    headers = dict(zip(["Anthropic-Version", "anthropic-version"], versions, strict=True))
    monkeypatch.delenv("ANTHROPIC_CUSTOM_HEADERS", raising=False)
    if use_environment:
        monkeypatch.setenv(
            "ANTHROPIC_CUSTOM_HEADERS", "\n".join(f"{key}: {value}" for key, value in headers.items())
        )
    requests: list[Any] = []

    def handler(request: Any) -> Any:
        requests.append(request)
        return http.Response(200, json=_message_json("claude-sonnet-4-6"))

    with http.Client(transport=http.MockTransport(handler)) as http_client:
        provider = ClaudeProvider(api_key="test-key")
        provider.client = Anthropic(
            api_key="test-key", http_client=http_client, max_retries=0,
            default_headers=None if use_environment else headers,
        )
        # Establish the selected version through the actual SDK transport first.
        provider.client.messages.create(
            model="claude-sonnet-4-6", max_tokens=10,
            messages=[{"role": "user", "content": "hi"}],
        )
        assert requests.pop().headers.get_list("anthropic-version") == [versions[-1]]
        request = LLMInput(
            model="claude-sonnet-4-6", messages=[Message(role=Role.USER, content="hi")],
            temperature=0.2,
        )
        if legacy_last:
            assert provider.generate(request).content == "ok"
            assert requests[0].headers.get_list("anthropic-version") == [versions[-1]]
            assert json.loads(requests[0].content)["temperature"] == 0.2
        else:
            with pytest.raises(ValueError, match="does not support temperature"):
                provider.generate(request)
            assert not requests


def _call(call_id: str, city: str) -> ToolCall:
    return ToolCall(id=call_id, name="weather", arguments={"city": city})


def _calls(*tool_calls: ToolCall, text: str = "") -> Message:
    return Message(role=Role.ASSISTANT, content=text, tool_calls=list(tool_calls))


def _result(call_id: str | None, text: str) -> Message:
    return Message(role=Role.TOOL, content=text, tool_call_id=call_id)


@pytest.mark.unit
def test_react_agent_sends_tool_calls_and_results_as_content_blocks() -> None:
    thinking = {"type": "thinking", "thinking": "", "signature": "sig"}
    cited = {
        "type": "text",
        "text": "Pune is in the list.",
        "citations": [
            {
                "type": "char_location",
                "cited_text": "Pune",
                "document_index": 0,
                "document_title": None,
                "start_char_index": 0,
                "end_char_index": 4,
            }
        ],
    }
    uses = [
        {"type": "tool_use", "id": "toolu_1", "name": "weather", "input": {"city": "Pune"}},
        {"type": "tool_use", "id": "toolu_2", "name": "weather", "input": {"city": None}},
    ]
    replies = [
        ([thinking, cited, *uses], "tool_use"),
        ([{"type": "text", "text": "24 in Pune"}], "end_turn"),
    ]
    requests: list[dict[str, Any]] = []

    def answer(request: Any) -> Any:
        requests.append(json.loads(request.content))
        content, stop_reason = replies[len(requests) - 1]
        return http.Response(
            200,
            json={
                "id": "msg_1",
                "type": "message",
                "role": "assistant",
                "model": "claude-test",
                "content": content,
                "stop_reason": stop_reason,
                "stop_sequence": None,
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    provider = ClaudeProvider(api_key="test-key")
    provider.client = Anthropic(
        api_key="test-key", http_client=http.Client(transport=http.MockTransport(answer))
    )
    registry = ToolRegistry()
    tool = ToolDefinition(name="weather", description="", parameters={})
    registry.register(tool, lambda city: "24" if city else "Which city?")
    question = Message(role=Role.USER, content="Weather?")

    output = asyncio.run(
        ReActAgent(provider, ToolExecutor(registry)).run(LLMInput(messages=[question], tools=[tool]))
    )

    assert output.content == "24 in Pune"
    assert requests[1]["messages"] == [
        {"role": "user", "content": "Weather?"},
        {"role": "assistant", "content": [thinking, cited, *uses]},
        {
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "24"},
                {"type": "tool_result", "tool_use_id": "toolu_2", "content": "Which city?"},
            ],
        },
    ]


@pytest.mark.unit
def test_generate_keeps_the_first_of_two_results_for_a_tool_call() -> None:
    provider = make_provider(make_response([SimpleNamespace(type="text", text="ok")]))

    provider.generate(
        LLMInput(
            messages=[
                Message(role=Role.USER, content="Weather?"),
                _calls(_call("toolu_1", "Pune"), text="Checking."),
                _result("toolu_1", "24"),
                _result("toolu_1", "25"),
                Message(role=Role.USER, content="And tomorrow?"),
                _result("toolu_1", "26"),
            ]
        )
    )

    assert provider.client.messages.last_params["messages"] == [
        {"role": "user", "content": "Weather?"},
        {
            "role": "assistant",
            "content": [
                {"type": "text", "text": "Checking."},
                {"type": "tool_use", "id": "toolu_1", "name": "weather", "input": {"city": "Pune"}},
            ],
        },
        {
            "role": "user",
            "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": "24"},
                {"type": "text", "text": "And tomorrow?"},
            ],
        },
    ]


@pytest.mark.unit
@pytest.mark.parametrize(
    ("history", "error"),
    [
        ([_calls(_call("toolu_1", "Pune"))], "Tool calls without a result: toolu_1"),
        (
            [
                _calls(_call("toolu_1", "Pune"), _call("toolu_2", "Delhi")),
                _result("toolu_1", "24"),
                Message(role=Role.USER, content="Well?"),
                _result("toolu_2", "11"),
            ],
            "Tool calls without a result: toolu_2",
        ),
        (
            [_result("toolu_1", "24"), _calls(_call("toolu_1", "Pune"))],
            "Tool result 'toolu_1' does not follow its tool call",
        ),
        (
            [_calls(_call("toolu_1", "Pune")), _result(None, "24")],
            "Tool result '' does not follow its tool call",
        ),
    ],
    ids=["no-result", "interrupted", "result-first", "no-id"],
)
def test_generate_rejects_unpaired_tool_history_before_the_request(
    history: list[Message], error: str
) -> None:
    provider = make_provider(make_response([SimpleNamespace(type="text", text="ok")]))

    with pytest.raises(ValueError, match=error):
        provider.generate(
            LLMInput(messages=[Message(role=Role.USER, content="Weather?"), *history])
        )

    assert provider.client.messages.last_params == {}
