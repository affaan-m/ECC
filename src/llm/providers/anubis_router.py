"""Anubis Router OpenAI-compatible provider adapter.

This route is opt-in: nothing reaches Anubis Router unless ``anubis_router`` is
the selected provider. Prompts, tool schemas and tool history then go to that
gateway and on to a host of the requested model, and the call is billed to the
account that owns ``ANUBIS_ROUTER_API_KEY``.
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

ANUBIS_ROUTER_BASE_URL = "https://api.anubisrouter.com/v1"
# A concrete model: the gateway has no automatic routing model.
DEFAULT_ANUBIS_ROUTER_MODEL = "anthropic/claude-sonnet-5.5"
REASONING_KEY = "anubis_router_reasoning_content"


def _parse_tool_arguments(raw_arguments: str | None) -> dict[str, Any]:
    if not raw_arguments:
        return {}

    try:
        arguments = json.loads(raw_arguments)
    except json.JSONDecodeError:
        return {"raw": raw_arguments}

    if isinstance(arguments, dict):
        return arguments
    return {"value": arguments}


def _to_message_param(message: Message) -> dict[str, Any]:
    param = cast(dict[str, Any], to_openai_message_param(message))
    reasoning = message.metadata.get(REASONING_KEY)
    if message.role == Role.ASSISTANT and message.tool_calls and isinstance(reasoning, str):
        param["reasoning_content"] = reasoning
    return param


class AnubisRouterProvider(LLMProvider):
    """Anubis Router endpoint using OpenAI-compatible chat completions.

    Model IDs are ``vendor/model``, listed at https://anubisrouter.com/models.
    """

    provider_type = ProviderType.ANUBIS_ROUTER
    api_key_env = "ANUBIS_ROUTER_API_KEY"
    base_url_env = "ANUBIS_ROUTER_BASE_URL"
    model_env = "ANUBIS_ROUTER_MODEL"
    default_base_url = ANUBIS_ROUTER_BASE_URL

    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        default_model: str | None = None,
    ) -> None:
        self.api_key = api_key or os.environ.get(self.api_key_env) or ""
        self.base_url = base_url or os.environ.get(self.base_url_env) or self.default_base_url
        env_model = read_model_env(self.model_env)
        self.default_model = default_model or env_model or DEFAULT_ANUBIS_ROUTER_MODEL
        self.client = OpenAI(api_key=self.api_key, base_url=self.base_url, _enforce_credentials=False)
        # Do not forward credentials or account identifiers inherited from OpenAI.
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

            response = self.client.chat.completions.create(**params)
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
                # Attribution comes from the response, never from the request.
                model=response.model,
                usage=usage,
                stop_reason=choice.finish_reason,
                metadata=metadata,
            )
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
