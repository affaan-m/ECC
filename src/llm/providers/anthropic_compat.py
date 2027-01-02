"""Message adapters shared by providers that speak the Anthropic Messages API."""

from __future__ import annotations

from typing import Any

from llm.core.types import Message, Role

JSONValue = None | bool | int | float | str | list["JSONValue"] | dict[str, "JSONValue"]


def serialize_provider_value(value: object) -> JSONValue:
    if value is None or isinstance(value, str | int | float | bool):
        return value
    if isinstance(value, dict):
        return {key: serialize_provider_value(item) for key, item in value.items()}
    if isinstance(value, list | tuple):
        return [serialize_provider_value(item) for item in value]

    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        return serialize_provider_value(model_dump(mode="json", exclude_none=True))
    if hasattr(value, "__dict__"):
        return {
            key: serialize_provider_value(item)
            for key, item in vars(value).items()
            if not key.startswith("_") and item is not None
        }
    raise TypeError(f"Unsupported provider value type: {type(value).__name__}")


def _anthropic_content_blocks(content: object) -> list[dict[str, Any]]:
    if isinstance(content, str):
        return [] if not content else [{"type": "text", "text": content}]
    if isinstance(content, list):
        return [dict(block) for block in content]
    raise TypeError("Anthropic message content must be text or content blocks")


def _anthropic_message(message: Message, content_key: str) -> dict[str, Any]:
    if message.role == Role.TOOL:
        if not message.tool_call_id:
            raise ValueError("Anthropic tool result messages require tool_call_id")
        return {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": message.tool_call_id,
                    "content": message.content,
                }
            ],
        }

    if message.role == Role.ASSISTANT:
        preserved_content = message.metadata.get(content_key)
        content = (
            [dict(block) for block in preserved_content]
            if isinstance(preserved_content, list)
            else _anthropic_content_blocks(message.content)
        )
        if not preserved_content and message.tool_calls:
            content.extend(
                {
                    "type": "tool_use",
                    "id": tool_call.id,
                    "name": tool_call.name,
                    "input": tool_call.arguments,
                }
                for tool_call in message.tool_calls
            )
        return {"role": "assistant", "content": content}

    return {"role": message.role.value, "content": message.content}


def to_anthropic_messages(
    messages: list[Message], content_key: str
) -> list[dict[str, Any]]:
    """Convert domain messages to the Anthropic schema, without system messages.

    ``content_key`` names the metadata entry that holds a provider's own content
    blocks. They go back unchanged, because thinking blocks are signed.
    """
    result: list[dict[str, Any]] = []
    for message in messages:
        if message.role == Role.SYSTEM:
            continue
        converted = _anthropic_message(message, content_key)
        if result and result[-1]["role"] == converted["role"]:
            result[-1]["content"] = _anthropic_content_blocks(
                result[-1]["content"]
            ) + _anthropic_content_blocks(converted["content"])
        else:
            result.append(converted)
    return result
