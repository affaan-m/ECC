"""MartLLM (martllm.com) OpenAI-compatible provider adapter.

This route is opt-in: it is used only when ``martllm`` is selected. Prompts, tool
schemas and tool history then go to MartLLM, a third-party hosted gateway that
passes them to an independent model provider. Requests are charged to the owner of
the key. Review https://martllm.com/privacy before sending private code.
"""

from __future__ import annotations

import json
import os
from typing import Any, cast

from openai import OpenAI

from llm.core.interface import (
    AuthenticationError,
    ContextLengthError,
    LLMProvider,
    RateLimitError,
)
from llm.core.types import (
    LLMInput,
    LLMOutput,
    Message,
    ModelInfo,
    ProviderType,
    Role,
    ToolCall,
)
from llm.providers.constants import EMPTY_FILTERED_RESPONSE_ERROR
from llm.providers.model_config import read_model_env
from llm.providers.openai_compat import to_openai_message_param

MARTLLM_BASE_URL = "https://api.martllm.com/v1"
DEFAULT_MARTLLM_MODEL = "deepseek/deepseek-v4.1-flash"
REASONING_KEY = "martllm_reasoning_content"


def _parse_tool_arguments(raw_arguments: str | None) -> dict[str, Any]:
    if not raw_arguments:
        return {}

    try:
        arguments = json.loads(raw_arguments)
    except json.JSONDecodeError:
        return {"raw": raw_arguments}
    try:
        # json.loads accepts NaN/Infinity (and 1e400), which tool-history replay refuses.
        json.dumps(arguments, allow_nan=False)
    except ValueError:
        return {"raw": raw_arguments}

    if isinstance(arguments, dict):
        return arguments
    return {"value": arguments}


def _to_message_param(message: Message) -> dict[str, Any]:
    param = cast(dict[str, Any], to_openai_message_param(message))
    # Some reasoning models refuse a tool result without the reasoning before it.
    reasoning = message.metadata.get(REASONING_KEY)
    if message.role == Role.ASSISTANT and message.tool_calls and isinstance(reasoning, str):
        param["reasoning_content"] = reasoning
    return param


def _to_output(response: Any) -> LLMOutput:
    if not response.choices or response.choices[0].message is None:
        raise ValueError(EMPTY_FILTERED_RESPONSE_ERROR)
    choice = response.choices[0]

    tool_calls = None
    if choice.message.tool_calls:
        tool_calls = [
            ToolCall(
                id=tc.id or "",
                name=tc.function.name,
                arguments=_parse_tool_arguments(tc.function.arguments),
            )
            for tc in choice.message.tool_calls
        ]

    usage = None
    if response.usage:
        usage = {
            "prompt_tokens": response.usage.prompt_tokens,
            "completion_tokens": response.usage.completion_tokens,
            "total_tokens": response.usage.total_tokens,
        }

    metadata: dict[str, Any] = {}
    reasoning = getattr(choice.message, "reasoning_content", None)
    if isinstance(reasoning, str):
        metadata[REASONING_KEY] = reasoning

    return LLMOutput(
        content=choice.message.content or "",
        tool_calls=tool_calls,
        model=response.model,
        usage=usage,
        stop_reason=choice.finish_reason,
        metadata=metadata,
    )


class MartLLMProvider(LLMProvider):
    """MartLLM endpoint using OpenAI-compatible chat completions."""

    provider_type = ProviderType.MARTLLM
    api_key_env = "MARTLLM_API_KEY"
    base_url_env = "MARTLLM_BASE_URL"
    model_env = "MARTLLM_MODEL"

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str | None = None,
    ) -> None:
        self.api_key = api_key or os.environ.get(self.api_key_env) or ""
        self.base_url = base_url or os.environ.get(self.base_url_env) or MARTLLM_BASE_URL
        self.default_model = (
            default_model or read_model_env(self.model_env) or DEFAULT_MARTLLM_MODEL
        )
        self.client = OpenAI(api_key=self.api_key, base_url=self.base_url, _enforce_credentials=False)
        # The SDK adds OPENAI_CUSTOM_HEADERS to every client. They can hold another service's
        # credentials, which must not reach MartLLM or replace its key. OPENAI_ORG_ID and
        # OPENAI_PROJECT_ID are read even when None is passed, so clear them here too.
        self.client._custom_headers = {}
        self.client.organization = None
        self.client.project = None
        self._models = [
            ModelInfo(
                name=self.default_model,
                provider=self.provider_type,
                supports_tools=True,
                supports_vision=False,
            )
        ]

    def generate(self, llm_input: LLMInput) -> LLMOutput:
        try:
            params: dict[str, Any] = {
                "model": llm_input.model or self.default_model,
                "messages": [_to_message_param(msg) for msg in llm_input.messages],
            }
            if llm_input.temperature != 1.0:
                params["temperature"] = llm_input.temperature
            if llm_input.max_tokens is not None:
                params["max_tokens"] = llm_input.max_tokens
            if llm_input.tools:
                params["tools"] = [tool.to_openai_tool() for tool in llm_input.tools]
            if "reasoning_effort" in llm_input.metadata:
                params["reasoning_effort"] = llm_input.metadata["reasoning_effort"]

            return _to_output(self.client.chat.completions.create(**params))
        except Exception as e:
            msg = str(e)
            status_code = getattr(e, "status_code", None)
            if status_code == 401:
                raise AuthenticationError(msg, provider=self.provider_type) from e
            if status_code == 429:
                raise RateLimitError(msg, provider=self.provider_type) from e
            if "context" in msg.lower() and "length" in msg.lower():
                raise ContextLengthError(msg, provider=self.provider_type) from e
            raise

    def list_models(self) -> list[ModelInfo]:
        return self._models.copy()

    def validate_config(self) -> bool:
        return bool(self.api_key)

    def get_default_model(self) -> str:
        return self.default_model
