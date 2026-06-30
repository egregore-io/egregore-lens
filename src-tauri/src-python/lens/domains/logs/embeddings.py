from __future__ import annotations

import json
import os
import urllib.request
from typing import Protocol


class EmbeddingProvider(Protocol):
    model: str
    dimensions: int

    def available_reason(self) -> str | None:
        ...

    def embed(self, texts: list[str]) -> list[list[float]]:
        ...


class DisabledEmbeddingProvider:
    model = ""
    dimensions = 1536

    def available_reason(self) -> str:
        return "embedding provider is not configured"

    def embed(self, texts: list[str]) -> list[list[float]]:
        raise RuntimeError(self.available_reason())


class OpenAICompatibleEmbeddingProvider:
    def __init__(self) -> None:
        self.url = os.getenv(
            "LENS_LOG_EMBEDDING_URL",
            "https://api.openai.com/v1/embeddings",
        )
        self.api_key = (
            os.getenv("LENS_LOG_EMBEDDING_API_KEY")
            or os.getenv("OPENAI_API_KEY")
            or ""
        )
        self.model = os.getenv("LENS_LOG_EMBEDDING_MODEL", "text-embedding-3-small")
        self.dimensions = int(os.getenv("LENS_LOG_EMBEDDING_DIMENSIONS", "1536"))

    def available_reason(self) -> str | None:
        if not self.api_key:
            return "embedding provider is not configured"
        return None

    def embed(self, texts: list[str]) -> list[list[float]]:
        reason = self.available_reason()
        if reason:
            raise RuntimeError(reason)
        body = json.dumps({"model": self.model, "input": texts}).encode("utf-8")
        req = urllib.request.Request(
            self.url,
            data=body,
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return [item["embedding"] for item in payload["data"]]


def default_embedding_provider() -> EmbeddingProvider:
    provider = OpenAICompatibleEmbeddingProvider()
    if provider.available_reason():
        return DisabledEmbeddingProvider()
    return provider
