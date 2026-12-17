import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import anthropic
import httpx
import httpx2
import pytest
from anthropic import Anthropic as AnthropicSDK
from openai import OpenAI as OpenAISDK

import llm.providers.minimax as minimax_module
from llm.core.types import (
    LLMInput,
    Message,
    ProviderType,
    Role,
    ToolCall,
    ToolDefinition,
)
from llm.providers.minimax import (
    DEFAULT_MINIMAX_MODEL,
    MINIMAX_ANTHROPIC_BASE_URL,
    MINIMAX_BASE_URL,
    MINIMAX_M3_1_FLASH_MODEL,
    MINIMAX_M3_MODEL,
    MiniMaxProvider,
)

pytestmark = pytest.mark.unit

CONTRACT_FIXTURE = Path(__file__).parent / "fixtures" / "minimax_contract.json"


class _OpenAICompletions:
    def __init__(self, response: SimpleNamespace | None = None) -> None:
        self.params = None
        self.response = response

    def create(self, **params: object) -> SimpleNamespace:
        self.params = params
        return self.response or SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        content="ok",
                        tool_calls=[
                            SimpleNamespace(
                                id="call_1",
                                function=SimpleNamespace(
                                    name="search",
                                    arguments='{"query":"docs"}',
                                ),
                            )
                        ],
                        reasoning_details=[
                            SimpleNamespace(type="reasoning.text", text="plan")
                        ],
                    ),
                    finish_reason="tool_calls",
                )
            ],
            model=params["model"],
            usage=SimpleNamespace(prompt_tokens=1, completion_tokens=2, total_tokens=3),
        )


class _OpenAIClient:
    def __init__(self, response: SimpleNamespace | None = None) -> None:
        self.completions = _OpenAICompletions(response)
        self.chat = SimpleNamespace(completions=self.completions)


class _AnthropicMessages:
    def __init__(self, response: SimpleNamespace | None = None) -> None:
        self.params = None
        self.response = response

    def create(self, **params: object) -> SimpleNamespace:
        self.params = params
        return self.response or SimpleNamespace(
            content=[SimpleNamespace(type="text", text="ok")],
            model=params["model"],
            usage=SimpleNamespace(input_tokens=1, output_tokens=2),
            stop_reason="end_turn",
        )


class _AnthropicClient:
    def __init__(self, response: SimpleNamespace | None = None) -> None:
        self.messages = _AnthropicMessages(response)


def _tool() -> ToolDefinition:
    return ToolDefinition(
        name="search",
        description="Search",
        parameters={"type": "object", "properties": {"query": {"type": "string"}}},
    )


def test_minimax_provider_exposes_documented_target_model(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MINIMAX_API_KEY", raising=False)
    monkeypatch.delenv("MINIMAX_BASE_URL", raising=False)
    monkeypatch.delenv("MINIMAX_MODEL", raising=False)

    provider = MiniMaxProvider()
    models = {model.name: model for model in provider.list_models()}

    assert provider.provider_type == ProviderType.MINIMAX
    assert provider.base_url == MINIMAX_BASE_URL
    assert provider.get_default_model() == DEFAULT_MINIMAX_MODEL
    assert provider.validate_config() is False
    assert provider.supports_vision() is True
    assert models[DEFAULT_MINIMAX_MODEL].context_window == 1_000_000
    assert models[DEFAULT_MINIMAX_MODEL].max_tokens is None
    assert models[DEFAULT_MINIMAX_MODEL].supports_vision is True
    assert models[MINIMAX_M3_1_FLASH_MODEL].context_window == 1_000_000
    assert models[MINIMAX_M3_MODEL].context_window == 1_000_000
    assert models[MINIMAX_M3_MODEL].max_tokens is None
    assert models[MINIMAX_M3_MODEL].supports_vision is True


def test_minimax_provider_lists_custom_default_model() -> None:
    provider = MiniMaxProvider(api_key="test", default_model="custom-model")

    assert {model.name for model in provider.list_models()} == {
        MINIMAX_M3_1_FLASH_MODEL,
        MINIMAX_M3_MODEL,
        "MiniMax-M4",
    }
    assert provider.supports_vision() is False


def test_minimax_provider_matches_recorded_official_contract() -> None:
    contract = json.loads(CONTRACT_FIXTURE.read_text())

    for endpoint in contract["endpoints"]:
        provider = MiniMaxProvider(api_key="test", base_url=endpoint["base_url"])
        models = {model.name: model for model in provider.list_models()}

        assert set(models) == set(endpoint["models"])
        for model_name, expected in endpoint["models"].items():
            assert models[model_name].context_window == expected["context_window"]
            assert models[model_name].supports_vision is expected["supports_vision"]
            assert models[model_name].max_tokens == expected.get("max_tokens")


def test_minimax_provider_uses_openai_chat_completions() -> None:
    provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_BASE_URL)
    client = _OpenAIClient()
    provider.client = client

    output = provider.generate(
        LLMInput(
            messages=[Message(role=Role.USER, content="hi")],
            tools=[_tool()],
            metadata={"thinking": {"type": "disabled"}},
        )
    )

    assert output.content == "ok"
    assert output.usage == {
        "prompt_tokens": 1,
        "completion_tokens": 2,
        "total_tokens": 3,
    }
    assert output.tool_calls == [
        ToolCall(id="call_1", name="search", arguments={"query": "docs"})
    ]
    assert output.metadata == {
        "openai_reasoning_details": [{"type": "reasoning.text", "text": "plan"}]
    }
    assert client.completions.params["extra_body"] == {"thinking": {"type": "disabled"}}
    assert client.completions.params["tools"][0]["type"] == "function"


@pytest.mark.parametrize("effort", ["low", "medium", "high", "xhigh", "max"])
@pytest.mark.parametrize("model", ["MiniMax-M4", MINIMAX_M3_1_FLASH_MODEL])
def test_minimax_adaptive_effort_on_both_protocols(model: str, effort: str) -> None:
    request = LLMInput(
        model=model,
        messages=[Message(role=Role.USER, content="hi")],
        metadata={"reasoning_effort": effort},
    )
    chat = MiniMaxProvider(api_key="test", base_url=MINIMAX_BASE_URL)
    chat.client = _OpenAIClient()
    chat.generate(request)
    assert chat.client.completions.params["reasoning_effort"] == effort

    messages = MiniMaxProvider(api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL)
    messages.client = _AnthropicClient()
    messages.generate(request)
    assert messages.client.messages.params["output_config"] == {"effort": effort}


def test_minimax_messages_preserves_native_output_config() -> None:
    provider = MiniMaxProvider(
        api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL, default_model="MiniMax-M4"
    )
    provider.client = _AnthropicClient()
    native = {"format": {"type": "text"}}
    messages = [Message(role=Role.USER, content="hi")]
    for config, want in [(native, "low"), ({**native, "effort": "max"}, "max")]:
        provider.generate(
            LLMInput(
                messages=messages,
                metadata={"reasoning_effort": "low", "output_config": config},
            )
        )
        assert provider.client.messages.params["output_config"] == {
            **native,
            "effort": want,
        }
    assert "effort" not in native
    provider.generate(LLMInput(messages=messages))
    assert "output_config" not in provider.client.messages.params
    provider.generate(
        LLMInput(
            model=MINIMAX_M3_MODEL,
            messages=messages,
            metadata={"reasoning_effort": "low"},
        )
    )
    assert "output_config" not in provider.client.messages.params


def test_minimax_provider_uses_anthropic_messages() -> None:
    provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL)
    client = _AnthropicClient(
        SimpleNamespace(
            content=[
                SimpleNamespace(type="thinking", thinking="plan", signature="sig"),
                SimpleNamespace(type="text", text="ok"),
                SimpleNamespace(
                    type="tool_use",
                    id="tool_1",
                    name="search",
                    input={"query": "docs"},
                ),
            ],
            model=DEFAULT_MINIMAX_MODEL,
            usage=SimpleNamespace(input_tokens=1, output_tokens=2),
            stop_reason="tool_use",
        )
    )
    provider.client = client

    output = provider.generate(
        LLMInput(
            messages=[
                Message(role=Role.SYSTEM, content="Be concise."),
                Message(role=Role.USER, content="hi"),
            ],
            max_tokens=128,
            tools=[_tool()],
            metadata={"thinking": {"type": "adaptive"}},
        )
    )

    assert provider.base_url == MINIMAX_ANTHROPIC_BASE_URL
    assert output.content == "ok"
    assert output.tool_calls == [
        ToolCall(id="tool_1", name="search", arguments={"query": "docs"})
    ]
    assert output.metadata == {
        "anthropic_content": [
            {"type": "thinking", "thinking": "plan", "signature": "sig"},
            {"type": "text", "text": "ok"},
            {
                "type": "tool_use",
                "id": "tool_1",
                "name": "search",
                "input": {"query": "docs"},
            },
        ]
    }
    assert output.usage == {
        "input_tokens": 1,
        "output_tokens": 2,
        "cache_creation_input_tokens": 0,
        "cache_read_input_tokens": 0,
    }
    assert client.messages.params["system"] == "Be concise."
    assert client.messages.params["messages"] == [{"role": "user", "content": "hi"}]
    assert client.messages.params["max_tokens"] == 128
    assert client.messages.params["thinking"] == {"type": "adaptive"}
    assert client.messages.params["tools"][0]["input_schema"]["type"] == "object"


def test_minimax_openai_provider_serializes_tool_and_reasoning_history() -> None:
    provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_BASE_URL)
    client = _OpenAIClient()
    provider.client = client

    provider.generate(
        LLMInput(
            messages=[
                Message(role=Role.USER, content="Find the docs."),
                Message(
                    role=Role.ASSISTANT,
                    content="",
                    tool_calls=[
                        ToolCall(
                            id="call_1",
                            name="search",
                            arguments={"query": "docs"},
                        )
                    ],
                    metadata={
                        "openai_reasoning_details": [
                            {"type": "reasoning.text", "text": "plan"}
                        ]
                    },
                ),
                Message(
                    role=Role.TOOL,
                    content="Found.",
                    tool_call_id="call_1",
                ),
            ]
        )
    )

    messages = client.completions.params["messages"]
    assert messages[1]["reasoning_details"] == [
        {"type": "reasoning.text", "text": "plan"}
    ]
    assert messages[1]["tool_calls"][0]["type"] == "function"
    assert messages[1]["tool_calls"][0]["id"] == "call_1"
    assert messages[1]["tool_calls"][0]["function"]["name"] == "search"
    assert json.loads(messages[1]["tool_calls"][0]["function"]["arguments"]) == {
        "query": "docs"
    }
    assert messages[2] == {
        "role": "tool",
        "content": "Found.",
        "tool_call_id": "call_1",
    }


def test_minimax_anthropic_provider_preserves_tool_history_blocks() -> None:
    provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL)
    client = _AnthropicClient()
    provider.client = client
    preserved_content = [
        {"type": "thinking", "thinking": "plan", "signature": "sig"},
        {
            "type": "tool_use",
            "id": "tool_1",
            "name": "search",
            "input": {"query": "docs"},
        },
        {
            "type": "tool_use",
            "id": "tool_2",
            "name": "search",
            "input": {"query": "examples"},
        },
    ]

    provider.generate(
        LLMInput(
            messages=[
                Message(role=Role.USER, content="Find references."),
                Message(
                    role=Role.ASSISTANT,
                    content="",
                    tool_calls=[
                        ToolCall(id="tool_1", name="search", arguments={}),
                        ToolCall(id="tool_2", name="search", arguments={}),
                    ],
                    metadata={"anthropic_content": preserved_content},
                ),
                Message(
                    role=Role.TOOL,
                    content="Found docs.",
                    tool_call_id="tool_1",
                ),
                Message(
                    role=Role.TOOL,
                    content="Found examples.",
                    tool_call_id="tool_2",
                ),
            ]
        )
    )

    assert client.messages.params["messages"] == [
        {"role": "user", "content": "Find references."},
        {"role": "assistant", "content": preserved_content},
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": "tool_1",
                    "content": "Found docs.",
                },
                {
                    "type": "tool_result",
                    "tool_use_id": "tool_2",
                    "content": "Found examples.",
                },
            ],
        },
    ]


def test_minimax_provider_preserves_structured_multimodal_content() -> None:
    openai_provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_BASE_URL)
    openai_client = _OpenAIClient()
    openai_provider.client = openai_client
    openai_content = [
        {"type": "text", "text": "Describe this clip."},
        {"type": "video_url", "video_url": {"url": "https://example.com/clip.mp4"}},
    ]
    openai_provider.generate(
        LLMInput(messages=[Message(role=Role.USER, content=openai_content)])
    )

    anthropic_provider = MiniMaxProvider(
        api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL
    )
    anthropic_client = _AnthropicClient()
    anthropic_provider.client = anthropic_client
    anthropic_content = [
        {"type": "text", "text": "Describe this image."},
        {
            "type": "image",
            "source": {
                "type": "url",
                "url": "https://example.com/image.png",
            },
        },
    ]
    anthropic_provider.generate(
        LLMInput(messages=[Message(role=Role.USER, content=anthropic_content)])
    )

    assert openai_client.completions.params["messages"][0]["content"] == openai_content
    assert anthropic_client.messages.params["messages"][0]["content"] == (
        anthropic_content
    )


def test_minimax_anthropic_provider_rejects_empty_responses() -> None:
    provider = MiniMaxProvider(api_key="test", base_url=MINIMAX_ANTHROPIC_BASE_URL)
    provider.client = _AnthropicClient(
        SimpleNamespace(
            content=[],
            model=DEFAULT_MINIMAX_MODEL,
            usage=SimpleNamespace(input_tokens=1, output_tokens=0),
            stop_reason="end_turn",
        )
    )

    with pytest.raises(ValueError, match="empty or filtered response"):
        provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))


@pytest.mark.parametrize(
    ("base_url", "expected_host"),
    [
        ("https://api.minimax.io/v1", "api.minimax.io"),
        ("https://api.minimaxi.com/v1", "api.minimaxi.com"),
    ],
)
def test_openai_base_url_yields_one_chat_completions_path(
    monkeypatch: pytest.MonkeyPatch,
    base_url: str,
    expected_host: str,
) -> None:
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl_test",
                "object": "chat.completion",
                "created": 0,
                "model": DEFAULT_MINIMAX_MODEL,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 1,
                    "completion_tokens": 1,
                    "total_tokens": 2,
                },
            },
        )

    http_client = httpx.Client(transport=httpx.MockTransport(handler))

    def openai_client(**kwargs: object) -> OpenAISDK:
        return OpenAISDK(
            api_key=cast(str, kwargs["api_key"]),
            base_url=cast(str, kwargs["base_url"]),
            http_client=http_client,
        )

    monkeypatch.setattr(minimax_module, "OpenAI", openai_client)
    provider = MiniMaxProvider(api_key="test", base_url=base_url)

    try:
        provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))
    finally:
        http_client.close()

    assert len(requests) == 1
    assert requests[0].url.host == expected_host
    assert requests[0].url.path == "/v1/chat/completions"
    assert requests[0].url.path.count("/v1/chat/completions") == 1


@pytest.mark.parametrize(
    ("configured_base_url", "expected_host"),
    [
        ("https://api.minimax.io/anthropic", "api.minimax.io"),
        ("https://api.minimaxi.com/anthropic", "api.minimaxi.com"),
    ],
)
def test_anthropic_base_url_yields_one_v1_messages_path(
    monkeypatch: pytest.MonkeyPatch,
    configured_base_url: str,
    expected_host: str,
) -> None:
    http = httpx2 if int(anthropic.__version__.split(".")[0]) >= 1 else httpx
    requests: list[Any] = []

    def handler(request: Any) -> Any:
        requests.append(request)
        return http.Response(
            200,
            json={
                "id": "msg_test",
                "type": "message",
                "role": "assistant",
                "model": DEFAULT_MINIMAX_MODEL,
                "content": [{"type": "text", "text": "ok"}],
                "stop_reason": "end_turn",
                "stop_sequence": None,
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        )

    http_client = http.Client(transport=http.MockTransport(handler))

    def anthropic_client(**kwargs: object) -> AnthropicSDK:
        return AnthropicSDK(
            api_key=cast(str, kwargs["api_key"]),
            base_url=cast(str, kwargs["base_url"]),
            http_client=http_client,
        )

    monkeypatch.setattr(minimax_module, "Anthropic", anthropic_client)
    provider = MiniMaxProvider(api_key="test", base_url=configured_base_url)

    try:
        provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))
    finally:
        http_client.close()

    assert len(requests) == 1
    assert requests[0].url.host == expected_host
    assert requests[0].url.path == "/anthropic/v1/messages"
    assert requests[0].url.path.count("/v1/messages") == 1


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
@pytest.mark.parametrize("model", ["MiniMax-M4", MINIMAX_M3_1_FLASH_MODEL])
@pytest.mark.parametrize("effort", [None, "low", "medium", "high", "xhigh", "max"])
def test_minimax_adaptive_effort_reaches_the_real_sdk_request(
    monkeypatch: pytest.MonkeyPatch, protocol: str, model: str, effort: str | None
) -> None:
    http = (
        httpx
        if protocol == "openai" or int(anthropic.__version__.split(".")[0]) == 0
        else httpx2
    )
    bodies: list[Any] = []

    def handler(request: Any) -> Any:
        bodies.append(json.loads(request.content))
        if protocol == "anthropic":
            response = {
                "id": "msg_test",
                "type": "message",
                "role": "assistant",
                "model": model,
                "content": [{"type": "text", "text": "ok"}],
                "stop_reason": "end_turn",
                "usage": {"input_tokens": 1, "output_tokens": 1},
            }
        else:
            response = {
                "id": "chat_test",
                "object": "chat.completion",
                "created": 0,
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": "ok"},
                        "finish_reason": "stop",
                    }
                ],
                "usage": {
                    "prompt_tokens": 1,
                    "completion_tokens": 1,
                    "total_tokens": 2,
                },
            }
        return http.Response(200, json=response)

    http_client = http.Client(transport=http.MockTransport(handler))
    base_url = (
        MINIMAX_ANTHROPIC_BASE_URL if protocol == "anthropic" else MINIMAX_BASE_URL
    )
    sdk = AnthropicSDK if protocol == "anthropic" else OpenAISDK
    client = sdk(api_key="test", base_url=base_url, http_client=http_client)
    monkeypatch.setattr(
        minimax_module,
        "Anthropic" if protocol == "anthropic" else "OpenAI",
        lambda **kwargs: client,
    )
    provider = MiniMaxProvider(api_key="test", base_url=base_url)
    metadata = {} if effort is None else {"reasoning_effort": effort}
    try:
        output = provider.generate(
            LLMInput(
                model=model,
                messages=[Message(role=Role.USER, content="hi")],
                metadata=metadata,
            )
        )
    finally:
        http_client.close()
    assert output.content == "ok"
    assert len(bodies) == 1
    assert bodies[0]["model"] == model
    assert "temperature" not in bodies[0]
    if protocol == "anthropic":
        assert bodies[0].get("output_config") == (
            None if effort is None else {"effort": effort}
        )
    else:
        assert bodies[0].get("reasoning_effort") == effort


def _sdk_http(protocol: str) -> Any:
    """The HTTP library the installed SDK builds on (anthropic 1.0+: httpx2)."""
    if protocol == "anthropic" and int(anthropic.__version__.split(".")[0]) >= 1:
        return httpx2
    return httpx


def _sdk_response(protocol: str, model: str) -> dict[str, Any]:
    if protocol == "anthropic":
        return {
            "id": "msg_test",
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{"type": "text", "text": "ok"}],
            "stop_reason": "end_turn",
            "usage": {"input_tokens": 1, "output_tokens": 1},
        }
    return {
        "id": "chat_test",
        "object": "chat.completion",
        "created": 0,
        "model": model,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": "ok"},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
    }


def _generate_through_sdk(
    monkeypatch: pytest.MonkeyPatch, protocol: str, llm_input: LLMInput
) -> tuple[Any, list[dict[str, Any]]]:
    """Run generate() through the real SDK; return (output or error, bodies)."""
    http = _sdk_http(protocol)
    bodies: list[dict[str, Any]] = []

    def handler(request: Any) -> Any:
        bodies.append(json.loads(request.content))
        return http.Response(200, json=_sdk_response(protocol, bodies[-1]["model"]))

    base_url = (
        MINIMAX_ANTHROPIC_BASE_URL if protocol == "anthropic" else MINIMAX_BASE_URL
    )
    sdk_name = "Anthropic" if protocol == "anthropic" else "OpenAI"
    sdk = AnthropicSDK if protocol == "anthropic" else OpenAISDK
    with http.Client(transport=http.MockTransport(handler)) as http_client:
        client = sdk(api_key="test", base_url=base_url, http_client=http_client)
        monkeypatch.setattr(minimax_module, sdk_name, lambda **kwargs: client)
        provider = MiniMaxProvider(api_key="test", base_url=base_url)
        try:
            return provider.generate(llm_input), bodies
        except ValueError as error:
            return error, bodies


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
@pytest.mark.parametrize(
    "model",
    [
        MINIMAX_M3_MODEL,
        MINIMAX_M3_1_FLASH_MODEL,
        "MiniMax-M4",
        "MiniMax-M4-Highspeed",
        "minimax-m4",
    ],
)
def test_minimax_fixed_temperature_models_reject_other_values(
    monkeypatch: pytest.MonkeyPatch, protocol: str, model: str
) -> None:
    llm_input = LLMInput(
        model=model,
        messages=[Message(role=Role.USER, content="hi")],
        temperature=0.2,
    )

    result, bodies = _generate_through_sdk(monkeypatch, protocol, llm_input)

    assert isinstance(result, ValueError)
    assert "fixes temperature at 1" in str(result)
    assert bodies == []


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
def test_minimax_fixed_temperature_models_accept_the_default(
    monkeypatch: pytest.MonkeyPatch, protocol: str
) -> None:
    llm_input = LLMInput(
        model="MiniMax-M4", messages=[Message(role=Role.USER, content="hi")]
    )

    result, bodies = _generate_through_sdk(monkeypatch, protocol, llm_input)

    assert result.content == "ok"
    assert len(bodies) == 1
    assert "temperature" not in bodies[0]


@pytest.mark.parametrize("protocol", ["openai", "anthropic"])
@pytest.mark.parametrize("temperature", [0.0, 0.2, 1.7])
def test_minimax_configurable_models_send_temperature_in_the_body(
    monkeypatch: pytest.MonkeyPatch, protocol: str, temperature: float
) -> None:
    # DeepSeek-Flash accepts [0, 2] with thinking off, per the model matrix.
    llm_input = LLMInput(
        model="DeepSeek-Flash",
        messages=[Message(role=Role.USER, content="hi")],
        temperature=temperature,
        metadata={"thinking": {"type": "disabled"}},
    )

    result, bodies = _generate_through_sdk(monkeypatch, protocol, llm_input)

    assert result.content == "ok"
    assert len(bodies) == 1
    assert bodies[0]["temperature"] == temperature
