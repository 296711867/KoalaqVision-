"""
KoalaqVision Studio Web UI Launcher.

Usage:
    python run_web.py                 # Auto-detect full backend; fallback to local OpenCV YuNet+SFace mode
    python run_web.py --preview       # Force local OpenCV YuNet+SFace mode (no Weaviate/InsightFace needed)
    python run_web.py --port 10770    # Custom port
"""

import argparse
import asyncio
import hashlib
import json
import os
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, File, Form, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles

ROOT_DIR = Path(__file__).resolve().parent
WEB_DIR = ROOT_DIR / "app" / "web"
DATA_DIR = ROOT_DIR / "data"
OPENCV_MODEL_DIR = DATA_DIR / "models" / "opencv_face"
PREVIEW_FACES_DIR = DATA_DIR / "preview_faces"

MAX_UPLOAD_BYTES = 16 * 1024 * 1024  # 16 MB safety cap
MAX_PERSON_ID_LEN = 64


def _calibrate_sface_cosine(cos_score: float) -> float:
    """Map SFace cosine similarity (same-person threshold ~0.363) to intuitive [0, 0.99] score."""
    return max(0.0, min(0.99, 0.5 + 0.65 * float(cos_score)))


def _safe_filename_stem(person_id: str) -> str:
    """Create a filesystem-safe, collision-resistant filename prefix for any Unicode person_id."""
    ascii_slug = re.sub(r"[^a-zA-Z0-9_-]+", "_", person_id).strip("_")[:24] or "person"
    digest = hashlib.sha256(person_id.encode("utf-8")).hexdigest()[:8]
    return f"{ascii_slug}_{digest}"


def _clamp_float(value: float, lo: float, hi: float) -> float:
    if value != value:  # NaN guard
        return lo
    return max(lo, min(hi, float(value)))


def _clamp_int(value: int, lo: int, hi: int) -> int:
    return max(lo, min(hi, int(value)))


def create_preview_app() -> FastAPI:
    preview_app = FastAPI(title="KoalaqVision Studio (Local OpenCV YuNet+SFace)", version="0.2.0")
    preview_app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @preview_app.middleware("http")
    async def no_cache_web_assets(request: Request, call_next):
        response = await call_next(request)
        if request.url.path.startswith("/web/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    PREVIEW_FACES_DIR.mkdir(parents=True, exist_ok=True)
    db_file = PREVIEW_FACES_DIR / "db.json"

    import cv2
    import numpy as np

    yunet_path = OPENCV_MODEL_DIR / "face_detection_yunet_2023mar.onnx"
    sface_path = OPENCV_MODEL_DIR / "face_recognition_sface_2021dec.onnx"

    detector = None
    recognizer = None
    infer_lock = threading.Lock()
    db_lock = threading.RLock()

    if yunet_path.exists() and hasattr(cv2, "FaceDetectorYN"):
        detector = cv2.FaceDetectorYN.create(
            str(yunet_path),
            "",
            (320, 320),
            score_threshold=0.65,
            nms_threshold=0.3,
            top_k=50,
        )

    if sface_path.exists() and hasattr(cv2, "FaceRecognizerSF"):
        recognizer = cv2.FaceRecognizerSF.create(str(sface_path), "")

    # Local persistent face store: { person_id: [ { image_id, img_face_url, feature, custom_data } ] }
    face_db: dict = {}
    if db_file.exists():
        try:
            loaded = json.loads(db_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                face_db = loaded
        except Exception:
            face_db = {}

    def save_db_atomic():
        """Atomically persist face_db to avoid partial/corrupt writes."""
        with db_lock:
            payload = json.dumps(face_db, ensure_ascii=False)
            tmp_path = db_file.with_suffix(".json.tmp")
            tmp_path.write_text(payload, encoding="utf-8")
            os.replace(tmp_path, db_file)

    def decode_image(raw: bytes):
        if not raw:
            return None
        arr = np.frombuffer(raw, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None or img.size == 0 or img.shape[0] < 8 or img.shape[1] < 8:
            return None
        return img

    def detect_faces(img_bgr):
        if detector is None:
            return []
        h, w = img_bgr.shape[:2]
        with infer_lock:
            detector.setInputSize((w, h))
            _, raw_faces = detector.detect(img_bgr)
        if raw_faces is None or len(raw_faces) == 0:
            return []
        faces_list = list(raw_faces)
        faces_list.sort(key=lambda f: float(f[2]) * float(f[3]), reverse=True)
        return faces_list

    def extract_feature(img_bgr, raw_face):
        if recognizer is None:
            return None
        with infer_lock:
            aligned = recognizer.alignCrop(img_bgr, raw_face)
            feat = recognizer.feature(aligned)
        return feat.flatten().astype(np.float32)

    def match_feature(feat_vec, confidence: float, top_k: int):
        if recognizer is None or feat_vec is None:
            return []
        with db_lock:
            if not face_db:
                return []
            snapshot = [
                (pid, list(samples))
                for pid, samples in face_db.items()
                if isinstance(samples, list) and samples
            ]

        f_query = feat_vec.reshape(1, -1).astype(np.float32)
        grouped = []
        for pid, samples in snapshot:
            matched_samples = []
            max_sim = 0.0
            for sample in samples:
                feat_list = sample.get("feature")
                if not feat_list:
                    continue
                stored = np.asarray(feat_list, dtype=np.float32).reshape(1, -1)
                if stored.shape != f_query.shape:
                    continue
                cos = float(recognizer.match(f_query, stored, cv2.FaceRecognizerSF_FR_COSINE))
                sim = round(_calibrate_sface_cosine(cos), 4)
                if sim >= confidence:
                    matched_samples.append(
                        {
                            "image_id": sample["image_id"],
                            "similarity": sim,
                            "img_url": sample.get("img_face_url"),
                            "img_face_url": sample.get("img_face_url"),
                            "custom_data": sample.get("custom_data") or {},
                        }
                    )
                if sim > max_sim:
                    max_sim = sim
            if matched_samples:
                matched_samples.sort(key=lambda x: x["similarity"], reverse=True)
                grouped.append(
                    {
                        "person_id": pid,
                        "max_similarity": round(max_sim, 4),
                        "faces": matched_samples,
                    }
                )
        grouped.sort(key=lambda x: x["max_similarity"], reverse=True)
        return grouped[:top_k]

    def run_match_sync(raw: bytes, confidence: float, top_k: int):
        t0 = time.perf_counter()
        if detector is None:
            return 503, {
                "code": 50001,
                "message": "Face detector model (YuNet) not loaded",
                "data": None,
            }

        img = decode_image(raw)
        t_load = time.perf_counter() - t0
        if img is None:
            return 400, {"code": 40000, "message": "Invalid or corrupted image file", "data": None}

        t_det0 = time.perf_counter()
        raw_faces = detect_faces(img)
        t_det = time.perf_counter() - t_det0

        if not raw_faces:
            total = round(time.perf_counter() - t0, 4)
            return 200, {
                "code": 40001,
                "message": "No face detected in query image",
                "data": None,
                "processing_time": total,
            }

        t_feat0 = time.perf_counter()
        detected_faces_out = []
        primary_matches = []

        for idx, rf in enumerate(raw_faces):
            x, y, w, h = [float(v) for v in rf[0:4]]
            score = round(_clamp_float(float(rf[14]), 0.0, 1.0), 4)
            landmarks = [
                [round(float(rf[4]), 1), round(float(rf[5]), 1)],
                [round(float(rf[6]), 1), round(float(rf[7]), 1)],
                [round(float(rf[8]), 1), round(float(rf[9]), 1)],
                [round(float(rf[10]), 1), round(float(rf[11]), 1)],
                [round(float(rf[12]), 1), round(float(rf[13]), 1)],
            ]
            feat = extract_feature(img, rf)
            matches = match_feature(feat, confidence, top_k)
            if idx == 0:
                primary_matches = matches
            top_hit = (
                {"person_id": matches[0]["person_id"], "similarity": matches[0]["max_similarity"]}
                if matches
                else None
            )
            detected_faces_out.append(
                {
                    "bbox": [round(x, 1), round(y, 1), round(x + w, 1), round(y + h, 1)],
                    "score": score,
                    "landmarks": landmarks,
                    "match": top_hit,
                }
            )

        t_feat = time.perf_counter() - t_feat0
        total = round(time.perf_counter() - t0, 4)

        return 200, {
            "code": 0,
            "message": f"Detected {len(detected_faces_out)} face(s), {len(primary_matches)} match(es)",
            "processing_time": total,
            "data": {
                "query_id": f"local-{int(time.time() * 1000)}",
                "query_face": detected_faces_out[0],
                "faces": detected_faces_out,
                "total_matches": len(primary_matches),
                "grouped_matches": primary_matches,
                "confidence_threshold": confidence,
                "top_k": top_k,
                "processing_time": {
                    "load": round(t_load, 4),
                    "face_detection": round(t_det, 4),
                    "feature_and_search": round(t_feat, 4),
                    "total": total,
                },
            },
        }

    def run_train_sync(raw: bytes, person_id: str, custom_dict: dict):
        if detector is None or recognizer is None:
            return 503, {
                "code": 50001,
                "message": "YuNet/SFace models not loaded",
                "data": None,
            }

        img = decode_image(raw)
        if img is None:
            return 400, {"code": 40000, "message": "Invalid or corrupted image file", "data": None}

        raw_faces = detect_faces(img)
        if not raw_faces:
            return 200, {"code": 40001, "message": "No face detected in image", "data": None}

        rf = raw_faces[0]
        feat = extract_feature(img, rf)
        if feat is None:
            return 503, {"code": 50001, "message": "SFace recognizer model not loaded", "data": None}

        image_id = uuid.uuid4().hex[:12]
        x, y, w, h = [int(v) for v in rf[0:4]]
        ih, iw = img.shape[:2]
        pad_x, pad_y = int(max(0, w) * 0.15), int(max(0, h) * 0.15)
        x1, y1 = max(0, x - pad_x), max(0, y - pad_y)
        x2, y2 = min(iw, x + max(1, w) + pad_x), min(ih, y + max(1, h) + pad_y)

        img_face_url = None
        if x2 > x1 and y2 > y1:
            crop = img[y1:y2, x1:x2]
            if crop.size > 0:
                ok, encoded = cv2.imencode(".jpg", crop, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
                if ok:
                    thumb_name = f"{_safe_filename_stem(person_id)}_{image_id}.jpg"
                    (PREVIEW_FACES_DIR / thumb_name).write_bytes(encoded.tobytes())
                    img_face_url = f"/images/preview_faces/{thumb_name}"

        with db_lock:
            face_db.setdefault(person_id, []).append(
                {
                    "image_id": image_id,
                    "img_face_url": img_face_url,
                    "feature": feat.tolist(),
                    "custom_data": custom_dict,
                }
            )
            save_db_atomic()

        return 200, {
            "code": 0,
            "message": "Face registered successfully",
            "data": {
                "image_id": image_id,
                "person_id": person_id,
                "img_face_url": img_face_url,
                "custom_data": custom_dict,
            },
        }

    @preview_app.get("/")
    async def root_redirect():
        return RedirectResponse(url="/web/")

    @preview_app.get("/web")
    async def web_redirect():
        return RedirectResponse(url="/web/")

    @preview_app.get("/health")
    async def health():
        return {
            "status": "healthy",
            "mode": "face",
            "models_loaded": detector is not None,
        }

    @preview_app.get("/api/web/status")
    async def web_status():
        model_label = (
            "YuNet + SFace (OpenCV ONNX)"
            if (detector is not None and recognizer is not None)
            else ("YuNet (OpenCV ONNX)" if detector is not None else "未检测到模型")
        )
        return {
            "status": "online",
            "app_name": "KoalaqVision (Local ONNX)",
            "version": "0.2.0",
            "mode": "face",
            "collection": "FaceData (Local)",
            "vector_dimension": 128 if recognizer is not None else 512,
            "models_loaded": detector is not None,
            "models": {
                "insightface_loaded": detector is not None,
                "face_model_name": model_label,
                "enable_liveness": False,
                "liveness_loaded": False,
            },
            "endpoints": {
                "match": "/api/face/match/file",
                "train": "/api/face/train/file",
                "list": "/api/face/person/list",
                "stats": "/api/face/person/stats/summary",
                "ws_predict": "/ws/predict",
            },
        }

    @preview_app.websocket("/ws/predict")
    async def ws_predict(websocket: WebSocket):
        """High-throughput binary JPEG WebSocket prediction stream."""
        await websocket.accept()
        conf = 0.70
        top_k = 5
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                if message.get("text") is not None:
                    try:
                        cfg = json.loads(message["text"])
                        if isinstance(cfg, dict):
                            if "confidence" in cfg:
                                conf = _clamp_float(float(cfg["confidence"]), 0.0, 1.0)
                            if "top_k" in cfg:
                                top_k = _clamp_int(int(cfg["top_k"]), 1, 50)
                    except Exception:
                        pass
                    continue

                raw = message.get("bytes")
                if not raw:
                    continue
                if len(raw) > MAX_UPLOAD_BYTES:
                    await websocket.send_json(
                        {"code": 40013, "message": "Image exceeds 16MB limit", "data": None}
                    )
                    continue

                try:
                    _, body = await asyncio.to_thread(run_match_sync, raw, conf, top_k)
                except Exception as exc:
                    body = {"code": 50000, "message": f"Inference error: {exc}", "data": None}
                await websocket.send_json(body)
        except WebSocketDisconnect:
            pass

    @preview_app.post("/api/face/match/file")
    async def preview_match_face(
        file: UploadFile = File(...),
        confidence: float = Form(0.70),
        top_k: int = Form(5),
        enable_liveness: bool = Form(True),
        save_temp: bool = Form(False),
    ):
        raw = await file.read(MAX_UPLOAD_BYTES + 1)
        if len(raw) > MAX_UPLOAD_BYTES:
            return JSONResponse(
                status_code=413,
                content={"code": 40013, "message": "Image exceeds 16MB limit", "data": None},
            )
        conf = _clamp_float(confidence, 0.0, 1.0)
        k = _clamp_int(top_k, 1, 50)
        status_code, body = await asyncio.to_thread(run_match_sync, raw, conf, k)
        return JSONResponse(status_code=status_code, content=body)

    @preview_app.post("/api/face/train/file")
    async def preview_train_face(
        file: UploadFile = File(...),
        person_id: str = Form(...),
        custom_data: Optional[str] = Form(None),
        enable_liveness: bool = Form(False),
    ):
        pid = person_id.strip()
        if not pid or len(pid) > MAX_PERSON_ID_LEN:
            return JSONResponse(
                status_code=400,
                content={"code": 40002, "message": f"person_id must be 1..{MAX_PERSON_ID_LEN} characters", "data": None},
            )

        custom_dict = {}
        if custom_data and custom_data.strip():
            try:
                parsed = json.loads(custom_data)
                if not isinstance(parsed, dict):
                    raise ValueError("custom_data must be a JSON object")
                custom_dict = parsed
            except Exception as exc:
                return JSONResponse(
                    status_code=400,
                    content={"code": 40003, "message": f"Invalid custom_data JSON: {exc}", "data": None},
                )

        raw = await file.read(MAX_UPLOAD_BYTES + 1)
        if len(raw) > MAX_UPLOAD_BYTES:
            return JSONResponse(
                status_code=413,
                content={"code": 40013, "message": "Image exceeds 16MB limit", "data": None},
            )

        status_code, body = await asyncio.to_thread(run_train_sync, raw, pid, custom_dict)
        return JSONResponse(status_code=status_code, content=body)

    @preview_app.get("/api/face/person/list")
    async def preview_list_persons():
        with db_lock:
            persons = [
                {
                    "person_id": k,
                    "image_count": len(v),
                    "thumbnail": v[-1].get("img_face_url") if v else None,
                }
                for k, v in face_db.items()
            ]
        return {"code": 0, "message": "ok", "data": {"total": len(persons), "persons": persons}}

    @preview_app.delete("/api/face/person/{person_id}")
    async def preview_delete_person(person_id: str):
        with db_lock:
            if person_id not in face_db:
                return JSONResponse(
                    status_code=404,
                    content={"code": 40401, "message": f"Person '{person_id}' not found", "data": None},
                )
            removed = face_db.pop(person_id, [])
            for sample in removed:
                url = sample.get("img_face_url") or ""
                if url.startswith("/images/preview_faces/"):
                    fname = Path(url).name
                    target = (PREVIEW_FACES_DIR / fname).resolve()
                    if target.parent == PREVIEW_FACES_DIR.resolve():
                        target.unlink(missing_ok=True)
            save_db_atomic()
        return {"code": 0, "message": "deleted", "data": {"person_id": person_id, "deleted_count": len(removed)}}

    @preview_app.get("/api/face/person/stats/summary")
    async def preview_stats():
        with db_lock:
            total_persons = len(face_db)
            total_faces = sum(len(v) for v in face_db.values())
        return {
            "code": 0,
            "message": "ok",
            "data": {
                "total_persons": total_persons,
                "total_faces": total_faces,
                "vector_dimension": 128 if recognizer is not None else 512,
            },
        }

    preview_app.mount("/images", StaticFiles(directory=str(DATA_DIR)), name="images")
    preview_app.mount("/web", StaticFiles(directory=str(WEB_DIR), html=True), name="web")
    return preview_app


def main():
    parser = argparse.ArgumentParser(description="Start KoalaqVision Studio Web UI")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=10770, help="Bind port (default: 10770)")
    parser.add_argument("--preview", action="store_true", help="Run in local OpenCV YuNet+SFace mode")
    args = parser.parse_args()

    import uvicorn

    if not args.preview:
        try:
            from app.main import app as full_app

            print(f"\n[KoalaqVision] Full backend ready -> http://{args.host}:{args.port}/web/\n")
            uvicorn.run(full_app, host=args.host, port=args.port)
            return
        except Exception as exc:
            print(f"[KoalaqVision] Full backend unavailable ({exc}); starting local OpenCV YuNet+SFace mode.")

    preview_app = create_preview_app()
    print(f"\n[KoalaqVision] Studio Web UI (YuNet + SFace) -> http://{args.host}:{args.port}/web/\n")
    uvicorn.run(preview_app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
