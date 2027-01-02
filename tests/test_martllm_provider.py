from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from llm.core.interface import AuthenticationError
from llm.core.types import LLMInput, Message, Role, ToolCall, ToolDefinition
from llm.providers.martllm import (
    DEFAULT_MARTLLM_MODEL,
    MARTLLM_BASE_URL,
    MartLLMProvider,
)
from llm.tools import ReActAgent, ToolExecutor, ToolRegistry

pytestmark = pytest.mark.unit

SEARCH = ToolDefinition(
    name="search",
    description="Search",
    parameters={"type": "object", "properties": {"query": {"type": "string"}}},
)


@pytest.fixture(autouse=True)
def _clean_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("API_KEY", "BASE_URL", "MODEL"):
        monkeypatch.delenv(f"MARTLLM_{name}", raising=False)


def _response(model: str = DEFAULT_MARTLLM_MODEL, **message: Any) -> SimpleNamespace:
    fields = {"content": "ok", "tool_calls": None, **message}
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(**fields), finish_reason="stop")],
        model=model,
        usage=SimpleNamespace(prompt_tokens=1, completion_tokens=2, total_tokens=3),
    )


def _provider(*responses: SimpleNamespace) -> tuple[MartLLMProvider, list[dict[str, Any]]]:
    provider = MartLLMProvider(api_key="test")
    requests: list[dict[str, Any]] = []
    pending = iter(responses)

    def create(**params: Any) -> SimpleNamespace:
        requests.append(params)
        return next(pending)

    provider.client = SimpleNamespace(  # type: ignore[assignment]
        chat=SimpleNamespace(completions=SimpleNamespace(create=create))
    )
    return provider, requests


def _call(arguments: str) -> SimpleNamespace:
    return SimpleNamespace(id="call_1", function=SimpleNamespace(name="search", arguments=arguments))


def test_defaults_and_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_API_KEY", "another-service")

    provider = MartLLMProvider()
    assert provider.base_url == MARTLLM_BASE_URL
    assert provider.get_default_model() == DEFAULT_MARTLLM_MODEL
    assert provider.validate_config() is False

    monkeypatch.setenv("MARTLLM_API_KEY", "key")
    monkeypatch.setenv("MARTLLM_MODEL", "moonshotai/kimi-k3")
    provider = MartLLMProvider()
    assert provider.validate_config() is True
    assert provider.get_default_model() == "moonshotai/kimi-k3"


def test_inherited_openai_headers_are_not_sent(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_CUSTOM_HEADERS", "authorization: Bearer other\nX-API-Key: other")
    monkeypatch.setenv("OPENAI_ORG_ID", "org-other")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "proj-other")
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(401, json={"error": {"message": "stop here"}})

    provider = MartLLMProvider(api_key="test")
    provider.client._client = httpx.Client(transport=httpx.MockTransport(respond))

    with pytest.raises(AuthenticationError):
        provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert requests[0].url == f"{MARTLLM_BASE_URL}/chat/completions"
    assert requests[0].headers.get_list("authorization") == ["Bearer test"]
    assert "x-api-key" not in requests[0].headers
    assert "openai-organization" not in requests[0].headers
    assert "openai-project" not in requests[0].headers


def test_request_and_served_model_attribution() -> None:
    provider, requests = _provider(_response(model="served-model"))

    output = provider.generate(
        LLMInput(
            messages=[Message(role=Role.USER, content="hi")],
            max_tokens=64,
            temperature=0.2,
            tools=[SEARCH],
            metadata={"reasoning_effort": "none"},
        )
    )

    assert output.model == "served-model"
    assert output.usage == {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}
    assert requests == [
        {
            "model": DEFAULT_MARTLLM_MODEL,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 64,
            "temperature": 0.2,
            "tools": [SEARCH.to_openai_tool()],
            "reasoning_effort": "none",
        }
    ]


def test_malformed_tool_arguments_are_kept() -> None:
    provider, _ = _provider(_response(content=None, tool_calls=[_call("{not-json")]))

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert output.content == ""
    assert output.tool_calls == [ToolCall(id="call_1", name="search", arguments={"raw": "{not-json"})]



@pytest.mark.parametrize("raw", ['{"score": NaN}', '{"score": Infinity}', '{"score": 1e400}'])
def test_non_finite_tool_arguments_are_kept_raw(raw: str) -> None:
    provider, _ = _provider(_response(content=None, tool_calls=[_call(raw)]))

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert output.tool_calls == [ToolCall(id="call_1", name="search", arguments={"raw": raw})]

async def test_agent_returns_reasoning_with_the_tool_result() -> None:
    provider, requests = _provider(
        _response(content=None, reasoning_content="look it up", tool_calls=[_call('{"query": "ecc"}')]),
        _response(content="found"),
    )
    registry = ToolRegistry()
    registry.register(SEARCH, lambda query: f"result for {query}")

    output = await ReActAgent(provider, ToolExecutor(registry)).run(
        LLMInput(messages=[Message(role=Role.USER, content="find ecc")], tools=[SEARCH])
    )

    assert output.content == "found"
    _, assistant, result = requests[1]["messages"]
    assert assistant["reasoning_content"] == "look it up"
    assert result == {"role": "tool", "content": "result for ecc", "tool_call_id": "call_1"}


def test_explicit_zero_token_limit_is_preserved() -> None:
    provider, requests = _provider(_response())

    provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")], max_tokens=0))

    assert requests[0]["max_tokens"] == 0
