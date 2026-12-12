"""Automated edge-case tests for KoalaqVision Studio Web UI backend."""

import io
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from PIL import Image
from fastapi.testclient import TestClient

from run_web import MAX_UPLOAD_BYTES, _safe_filename_stem, create_preview_app


def _make_blank_jpeg(w: int = 320, h: int = 240) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (w, h), (110, 130, 150)).save(buf, format="JPEG")
    return buf.getvalue()


def test_status_health_and_nocache():
    client = TestClient(create_preview_app())

    r_status = client.get("/api/web/status")
    assert r_status.status_code == 200
    st = r_status.json()
    assert st["models_loaded"] is True
    assert st["mode"] == "face"
    assert st["vector_dimension"] == 128

    r_health = client.get("/health")
    assert r_health.status_code == 200
    assert r_health.json()["status"] == "healthy"

    r_web = client.get("/web/app.js")
    assert r_web.status_code == 200
    assert "no-cache" in r_web.headers.get("cache-control", "")


def test_match_edge_cases():
    client = TestClient(create_preview_app())

    # Empty bytes -> 400
    r_empty = client.post("/api/face/match/file", files={"file": ("empty.jpg", b"", "image/jpeg")})
    assert r_empty.status_code == 400

    # Corrupt bytes -> 400
    r_bad = client.post("/api/face/match/file", files={"file": ("bad.jpg", b"not-an-image", "image/jpeg")})
    assert r_bad.status_code == 400

    # Oversized payload -> 413
    r_big = client.post(
        "/api/face/match/file",
        files={"file": ("big.jpg", b"\x00" * (MAX_UPLOAD_BYTES + 10), "image/jpeg")},
    )
    assert r_big.status_code == 413

    # Valid blank image with extreme confidence/top_k -> 200 code 40001 (No face)
    r_blank = client.post(
        "/api/face/match/file",
        files={"file": ("blank.jpg", _make_blank_jpeg(), "image/jpeg")},
        data={"confidence": "9.5", "top_k": "-5"},
    )
    assert r_blank.status_code == 200
    assert r_blank.json()["code"] == 40001


def test_train_and_delete_validation():
    client = TestClient(create_preview_app())
    jpeg = _make_blank_jpeg()

    # Empty person_id -> 400
    r_empty_id = client.post(
        "/api/face/train/file",
        files={"file": ("a.jpg", jpeg, "image/jpeg")},
        data={"person_id": "   "},
    )
    assert r_empty_id.status_code == 400

    # Too long person_id -> 400
    r_long_id = client.post(
        "/api/face/train/file",
        files={"file": ("a.jpg", jpeg, "image/jpeg")},
        data={"person_id": "x" * 100},
    )
    assert r_long_id.status_code == 400

    # Malformed custom_data JSON -> 400
    r_bad_json = client.post(
        "/api/face/train/file",
        files={"file": ("a.jpg", jpeg, "image/jpeg")},
        data={"person_id": "alice", "custom_data": "{not-json"},
    )
    assert r_bad_json.status_code == 400

    # Non-dict custom_data JSON -> 400
    r_arr_json = client.post(
        "/api/face/train/file",
        files={"file": ("a.jpg", jpeg, "image/jpeg")},
        data={"person_id": "alice", "custom_data": "[1,2,3]"},
    )
    assert r_arr_json.status_code == 400

    # Delete non-existent person -> 404
    r_del = client.delete("/api/face/person/does_not_exist_999")
    assert r_del.status_code == 404


def test_safe_filename_stem():
    stem1 = _safe_filename_stem("../../etc/passwd")
    assert "/" not in stem1 and "\\" not in stem1 and ".." not in stem1

    stem2 = _safe_filename_stem("张三/研发:01")
    stem3 = _safe_filename_stem("李四/研发:01")
    assert stem2 != stem3
    assert "/" not in stem2 and ":" not in stem2


def test_ws_predict_stream():
    import time

    client = TestClient(create_preview_app())
    jpeg = _make_blank_jpeg(640, 480)
    with client.websocket_connect("/ws/predict") as ws:
        ws.send_text('{"confidence": 0.72, "top_k": 5}')
        # Warmup
        ws.send_bytes(jpeg)
        resp = ws.receive_json()
        assert resp["code"] == 40001

        t0 = time.perf_counter()
        n = 20
        for _ in range(n):
            ws.send_bytes(jpeg)
            r = ws.receive_json()
            assert r["code"] == 40001
        dt = time.perf_counter() - t0
        fps = n / dt
        print(f"WS 640x480 end-to-end throughput: {fps:.1f} FPS ({dt/n*1000:.1f} ms/frame)")


if __name__ == "__main__":
    test_status_health_and_nocache()
    test_match_edge_cases()
    test_train_and_delete_validation()
    test_safe_filename_stem()
    test_ws_predict_stream()
    print("ALL EDGE-CASE TESTS PASSED")
