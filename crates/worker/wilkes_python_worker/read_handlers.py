"""Read requests: one operation of one reader, answered with one event."""

import traceback
from functools import lru_cache
from typing import Optional

from .handlers import unmet_need
from .ipc import emit
from .protocol import (
    ReadRequest,
    WorkerRequest,
    event_cancelled,
    event_done,
    event_error,
    event_read,
)
from .reading import Cancelled, Reader, cancel_token, load_reader


#: The reader, the verifier a draft is put to after it, the model that explains
#: what the verifier doubts, and the one that answers the writer's own questions.
@lru_cache(maxsize=4)
def get_reader(
    engine: str, model_id: str, device: str, ignore_repo_code: bool, quantise: Optional[int]
) -> Reader:
    return load_reader(engine, model_id, device, ignore_repo_code, quantise)


def read(request: WorkerRequest) -> None:
    operation: ReadRequest = request["read"]
    cancel_token.begin(operation["id"])
    try:
        reader = get_reader(
            request["engine"]["Read"], request["model"],
            request.get("device", "auto"), request["ignore_repo_code"],
            operation.get("quantise"),
        )
        result = OPERATIONS[operation["op"]](reader, operation)
    except Cancelled:
        emit(event_cancelled())
        return
    except Exception as error:
        need = unmet_need(error)
        emit(need if need else event_error(traceback.format_exc()))
        return
    finally:
        cancel_token.end()
    emit(event_read(result))
    emit(event_done())


def capability(reader: Reader, _: ReadRequest) -> dict:
    return {"kind": "capability", **reader.capability()}


def token_logprobs(reader: Reader, request: ReadRequest) -> dict:
    return {"kind": "token_logprobs", **reader.token_logprobs(
        request["context"], request["text"], request["alternatives"],
        request["expect"], request.get("reading"),
    )}


def continuations(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "continuations",
        "items": reader.continuations(request["items"]),
    }


def judgements(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "judgements",
        "items": reader.judgements(request["items"], request["answers"]),
    }


def expectations(reader: Reader, request: ReadRequest) -> dict:
    return {
        "kind": "expectations",
        "items": reader.expectations(request["contexts"], request["tokens"]),
    }


OPERATIONS = {
    "capability": capability,
    "token_logprobs": token_logprobs,
    "continuations": continuations,
    "judgements": judgements,
    "expectations": expectations,
}
