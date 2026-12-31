from types import SimpleNamespace
from typing import Any

import pytest

from llm.core.types import LLMInput, Message, Role, ToolCall, ToolDefinition
from llm.providers.aiapi_network import (
    AIAPI_NETWORK_BASE_URL,
    DEFAULT_AIAPI_NETWORK_MODEL,
    AIAPINetworkProvider,
)
from llm.tools import ReActAgent, ToolExecutor, ToolRegistry

SEARCH = ToolDefinition(
    name="search",
    description="Search",
    parameters={"type": "object", "properties": {"query": {"type": "string"}}},
)


def _response(model: str = DEFAULT_AIAPI_NETWORK_MODEL, **message: Any) -> SimpleNamespace:
    fields = {"content": "ok", "tool_calls": None, **message}
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(**fields), finish_reason="stop")],
        model=model,
        usage=SimpleNamespace(prompt_tokens=1, completion_tokens=2, total_tokens=3),
    )


def _provider(*responses: SimpleNamespace) -> tuple[AIAPINetworkProvider, list[dict[str, Any]]]:
    provider = AIAPINetworkProvider(api_key="test")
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
    for name in ("API_KEY", "BASE_URL", "MODEL"):
        monkeypatch.delenv(f"AIAPI_NETWORK_{name}", raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "another-service")

    provider = AIAPINetworkProvider()
    assert provider.base_url == AIAPI_NETWORK_BASE_URL
    assert provider.get_default_model() == DEFAULT_AIAPI_NETWORK_MODEL
    assert provider.validate_config() is False

    monkeypatch.setenv("AIAPI_NETWORK_API_KEY", "key")
    monkeypatch.setenv("AIAPI_NETWORK_MODEL", "glm-5.3-flash")
    provider = AIAPINetworkProvider()
    assert provider.validate_config() is True
    assert provider.get_default_model() == "glm-5.3-flash"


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
            "model": DEFAULT_AIAPI_NETWORK_MODEL,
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
