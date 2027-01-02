"""Provider adapters for multiple LLM backends."""

from llm.providers.aiapi_network import AIAPINetworkProvider
from llm.providers.anubis_router import AnubisRouterProvider
from llm.providers.astraflow import AstraflowCNProvider, AstraflowProvider
from llm.providers.atlas import AtlasProvider
from llm.providers.claude import ClaudeProvider
from llm.providers.minimax import MiniMaxProvider
from llm.providers.ollama import OllamaProvider
from llm.providers.openai import OpenAIProvider
from llm.providers.quicksilverpro import QuickSilverProProvider
from llm.providers.resolver import get_provider, register_provider

__all__ = (
    "AIAPINetworkProvider",
    "AnubisRouterProvider",
    "AstraflowCNProvider",
    "AstraflowProvider",
    "AtlasProvider",
    "ClaudeProvider",
    "MiniMaxProvider",
    "OpenAIProvider",
    "OllamaProvider",
    "QuickSilverProProvider",
    "get_provider",
    "register_provider",
)
