"""
IPC contract between the Rust host and this Python worker.

Inbound shape mirrors WorkerRequest in crates/core/src/worker/ipc.rs.
Outbound shapes mirror WorkerEvent in crates/core/src/worker/ipc.rs.

When either Rust struct changes, update this file to match.
"""

from typing import Any, List, Optional, TypedDict


# ── Inbound (Rust → Python, deserialized from stdin JSON) ────────────────────

class ReadRequest(TypedDict, total=False):
    """Mirrors ReadRequest in crates/core/src/read/mod.rs, whose operations say
    which of the other fields each one carries."""
    id: int                         # what a cancel names
    op: str                         # one of read_handlers.OPERATIONS
    quantise: int                   # bits to load the weights at; absent: as they are stored


class WorkerRequest(TypedDict):
    mode: str                       # "embed" | "info" | "read"
    engine: Any                     # the role, such as {"Read": "mlx"}
    model: str                      # HuggingFace model ID
    device: str                     # "auto" | "cpu" | "mps" | "cuda"
    texts: Optional[List[str]]      # present in "embed" mode
    batch_size: int                 # present in "embed" mode: texts per forward pass
    ignore_repo_code: bool          # load without the code the model's repository ships
    read: ReadRequest               # present in "read" mode


class CancelSignal(TypedDict, total=False):
    cancel: bool
    request: Optional[int]          # the read it withdraws; absent: the running one


# ── Outbound (Python → Rust, emitted as JSON lines on stdout) ─────────────────
# Each function produces a dict that serde will deserialize as the named
# WorkerEvent variant.  Keep the key names in sync with the Rust enum.

def event_embeddings(vectors: List[List[float]]) -> dict:
    return {"Embeddings": vectors}

def event_info(dimension: int, max_seq_length: int) -> dict:
    return {"Info": {"dimension": dimension, "max_seq_length": max_seq_length}}

def event_download_progress(bytes_received: int, total_bytes: int) -> dict:
    return {"Progress": {"Download": {
        "bytes_received": bytes_received,
        "total_bytes": total_bytes,
        "done": False,
    }}}

def event_unmet(packages: List[str], architecture: bool, detail: str) -> dict:
    return {"Unmet": {
        "packages": packages,
        "architecture": architecture,
        "detail": detail,
    }}

def event_read(result: Any) -> dict:
    return {"Read": result}

def event_cancelled() -> dict:
    return {"Cancelled": None}

def event_done() -> dict:
    return {"Done": None}

def event_error(message: str) -> dict:
    return {"Error": message}
