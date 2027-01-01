from types import SimpleNamespace

import httpx
import pytest

from llm.core.interface import AuthenticationError
from llm.core.types import (
    LLMInput,
    Message,
    ProviderType,
    Role,
    ToolCall,
    ToolDefinition,
)
from llm.providers.anubis_router import (
    ANUBIS_ROUTER_BASE_URL,
    DEFAULT_ANUBIS_ROUTER_MODEL,
    AnubisRouterProvider,
)
from llm.tools import ReActAgent, ToolExecutor, ToolRegistry

pytestmark = pytest.mark.unit


@pytest.fixture(autouse=True)
def _clean_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("API_KEY", "BASE_URL", "MODEL"):
        monkeypatch.delenv(f"ANUBIS_ROUTER_{name}", raising=False)


class _Completions:
    def __init__(self, response: SimpleNamespace) -> None:
        self.params = None
        self.response = response

    def create(self, **params):
        self.params = params
        return self.response


class _Client:
    def __init__(self, response: SimpleNamespace) -> None:
        self.completions = _Completions(response)
        self.chat = SimpleNamespace(completions=self.completions)


def _response(**overrides) -> SimpleNamespace:
    message = SimpleNamespace(content="ok", tool_calls=None)
    choice = SimpleNamespace(message=message, finish_reason="stop")
    defaults = {
        "choices": [choice],
        "model": DEFAULT_ANUBIS_ROUTER_MODEL,
        "usage": SimpleNamespace(prompt_tokens=1, completion_tokens=2, total_tokens=3),
    }
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def test_anubis_router_provider_defaults_to_the_hosted_endpoint(monkeypatch):
    monkeypatch.delenv("ANUBIS_ROUTER_API_KEY", raising=False)
    monkeypatch.delenv("ANUBIS_ROUTER_BASE_URL", raising=False)
    monkeypatch.delenv("ANUBIS_ROUTER_MODEL", raising=False)

    provider = AnubisRouterProvider()

    assert provider.provider_type == ProviderType.ANUBIS_ROUTER
    assert provider.base_url == ANUBIS_ROUTER_BASE_URL
    assert provider.get_default_model() == DEFAULT_ANUBIS_ROUTER_MODEL
    assert provider.validate_config() is False


def test_anubis_router_provider_reads_env_config(monkeypatch):
    monkeypatch.setenv("ANUBIS_ROUTER_API_KEY", "anubis-key")
    monkeypatch.setenv("ANUBIS_ROUTER_BASE_URL", "http://localhost:8080/v1")
    monkeypatch.setenv("ANUBIS_ROUTER_MODEL", "deepseek/deepseek-v4.1-flash")

    provider = AnubisRouterProvider()

    assert provider.api_key == "anubis-key"
    assert provider.base_url == "http://localhost:8080/v1"
    assert provider.get_default_model() == "deepseek/deepseek-v4.1-flash"
    assert provider.validate_config() is True


def test_inherited_openai_headers_are_not_sent(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("OPENAI_CUSTOM_HEADERS", "authorization: Bearer other\nX-API-Key: other")
    monkeypatch.setenv("OPENAI_ORG_ID", "org-other")
    monkeypatch.setenv("OPENAI_PROJECT_ID", "proj-other")
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(401, json={"error": {"message": "stop here"}})

    provider = AnubisRouterProvider(api_key="test")
    provider.client._client = httpx.Client(transport=httpx.MockTransport(respond))

    with pytest.raises(AuthenticationError):
        provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert requests[0].url == f"{ANUBIS_ROUTER_BASE_URL}/chat/completions"
    assert requests[0].headers.get_list("authorization") == ["Bearer test"]
    assert "x-api-key" not in requests[0].headers
    assert "openai-organization" not in requests[0].headers
    assert "openai-project" not in requests[0].headers


def test_anubis_router_provider_sends_only_the_options_that_were_set():
    provider = AnubisRouterProvider(api_key="test")
    client = _Client(_response())
    provider.client = client

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert output.content == "ok"
    assert output.usage == {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}
    assert client.completions.params == {
        "model": DEFAULT_ANUBIS_ROUTER_MODEL,
        "messages": [{"role": "user", "content": "hi"}],
    }

    tool = ToolDefinition(name="search", description="Search", parameters={"type": "object"})
    provider.generate(
        LLMInput(
            messages=[Message(role=Role.USER, content="hi")],
            temperature=0.2,
            max_tokens=128,
            tools=[tool],
        )
    )

    assert client.completions.params["temperature"] == 0.2
    assert client.completions.params["max_tokens"] == 128
    assert client.completions.params["tools"] == [tool.to_openai_tool()]


@pytest.mark.parametrize("served_model", ["anthropic/claude-haiku-5.5", "openai/gpt-6.1-sol"])
def test_anubis_router_provider_attributes_the_model_named_in_the_response(served_model):
    provider = AnubisRouterProvider(api_key="test")
    provider.client = _Client(_response(model=served_model))

    output = provider.generate(
        LLMInput(messages=[Message(role=Role.USER, content="hi")], model="anthropic/claude-haiku-5.5")
    )

    assert output.model == served_model


@pytest.mark.parametrize(
    ("raw_arguments", "arguments"),
    [
        ('{"query":"ecc"}', {"query": "ecc"}),
        ("", {}),
        ("[1, 2]", {"value": [1, 2]}),
        ("{not-json", {"raw": "{not-json"}),
    ],
)
def test_anubis_router_provider_parses_tool_calls(raw_arguments, arguments):
    provider = AnubisRouterProvider(api_key="test")
    tool_call = SimpleNamespace(id="call_1", function=SimpleNamespace(name="search", arguments=raw_arguments))
    message = SimpleNamespace(content="", tool_calls=[tool_call])
    provider.client = _Client(
        _response(choices=[SimpleNamespace(message=message, finish_reason="tool_calls")], usage=None)
    )

    output = provider.generate(LLMInput(messages=[Message(role=Role.USER, content="hi")]))

    assert output.tool_calls == [ToolCall(id="call_1", name="search", arguments=arguments)]
    assert output.stop_reason == "tool_calls"
    assert output.usage is None


def test_blank_base_url_uses_the_hosted_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANUBIS_ROUTER_BASE_URL", "")

    provider = AnubisRouterProvider(api_key="test")

    assert provider.base_url == ANUBIS_ROUTER_BASE_URL


async def test_agent_returns_reasoning_with_the_tool_result() -> None:
    requests = []
    responses = iter([
        SimpleNamespace(
            choices=[SimpleNamespace(
                message=SimpleNamespace(
                    content=None,
                    reasoning_content="look it up",
                    tool_calls=[SimpleNamespace(
                        id="call_1",
                        function=SimpleNamespace(name="search", arguments='{"query": "ecc"}'),
                    )],
                ),
                finish_reason="tool_calls",
            )],
            model=DEFAULT_ANUBIS_ROUTER_MODEL,
            usage=None,
        ),
        _response(choices=[SimpleNamespace(
            message=SimpleNamespace(content="found", tool_calls=None),
            finish_reason="stop",
        )]),
    ])

    def create(**params):
        requests.append(params)
        return next(responses)

    provider = AnubisRouterProvider(api_key="test")
    provider.client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    tool = ToolDefinition(
        name="search",
        description="Search",
        parameters={"type": "object", "properties": {"query": {"type": "string"}}},
    )
    registry = ToolRegistry()
    registry.register(tool, lambda query: f"result for {query}")

    output = await ReActAgent(provider, ToolExecutor(registry)).run(
        LLMInput(messages=[Message(role=Role.USER, content="find ecc")], tools=[tool])
    )

    assert output.content == "found"
    _, assistant, result = requests[1]["messages"]
    assert assistant["reasoning_content"] == "look it up"
    assert result == {"role": "tool", "content": "result for ecc", "tool_call_id": "call_1"}
