import sys
import json
import logging
import queue
import threading
import traceback
from typing import Optional

from .ipc import emit
from .handlers import embed_texts, info
from .read_handlers import read
from .reading import cancel_token
from .protocol import WorkerRequest, event_error

def configure_logging():
    # Configure logging to stderr so the Rust side can capture and display it
    logging.basicConfig(
        level=logging.INFO,
        format="%(name)s - %(levelname)s - %(message)s",
        stream=sys.stderr
    )

    # Disable info logs from huggingface_hub and its underlying http client
    logging.getLogger("huggingface_hub").setLevel(logging.WARNING)
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        from huggingface_hub.utils import logging as hf_logging
        hf_logging.set_verbosity_warning()
    except ImportError:
        pass

    # Ensure transformers is also verbose enough
    try:
        from transformers.utils import logging as tf_logging
        tf_logging.set_verbosity_warning()
        tf_logging.enable_default_handler()
    except ImportError:
        pass

# Mirrors WorkerRequest::redacted_for_log on the Rust side. A payload logged
# verbatim is megabytes a line — a base64 image especially — and the log is
# what someone reads to find out whether the worker is doing anything.
BULK_FIELDS = ("texts", "recognize", "read")


def redacted_for_log(request: WorkerRequest) -> dict:
    return {
        key: f"<{key} payload>" if key in BULK_FIELDS else value
        for key, value in request.items()
    }


def receive(requests: "queue.Queue[Optional[str]]") -> None:
    """Queue what the host sends, acting on a cancel at once.

    On a thread of its own because a cancel is only useful while a request is
    being served, which is when the main thread is not reading.
    """
    for line in sys.stdin:
        try:
            signal = json.loads(line)
        except ValueError:
            # Answered where requests are, so that the error ends the request.
            requests.put(line)
            continue
        if isinstance(signal, dict) and signal.get("cancel") is True:
            cancel_token.cancel(signal.get("request"))
        else:
            requests.put(line)
    # The host is gone, and so is whoever wanted the answer.
    cancel_token.cancel(None)
    requests.put(None)


def main():
    configure_logging()

    requests: "queue.Queue[Optional[str]]" = queue.Queue()
    threading.Thread(target=receive, args=(requests,), daemon=True).start()

    while True:
        line = requests.get()
        if line is None:
            break

        try:
            request: WorkerRequest = json.loads(line)
            sys.stderr.write(f"Request: {json.dumps(redacted_for_log(request))}\n")
            mode = request.get("mode", "embed")

            if mode == "embed":
                embed_texts(request)
            elif mode == "info":
                info(request)
            elif mode == "read":
                read(request)
            else:
                emit(event_error(f"Unknown mode: {mode}"))
        except Exception:
            emit(event_error(traceback.format_exc()))

if __name__ == "__main__":
    main()
