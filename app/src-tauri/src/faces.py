"""Sample a short source interval locally. No files or identity embeddings."""
import base64
import json
import pathlib
import subprocess
import sys

import cv2
import numpy as np

cv2.setNumThreads(1)
roots = [getattr(getattr(cv2, "data", None), "haarcascades", None),
         "/usr/share/opencv4/haarcascades", "/usr/local/share/opencv4/haarcascades"]
paths = [pathlib.Path(root) / "haarcascade_frontalface_default.xml" for root in roots if root]
detector = cv2.CascadeClassifier(str(next(p for p in paths if p.is_file())))
path, start, duration, thumbnails = sys.argv[1:]
try:
    raw = subprocess.check_output([
        "ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-ss", start,
        "-t", duration, "-i", path, "-an", "-vf",
        "fps=4:round=up,scale=480:480:force_original_aspect_ratio=decrease:flags=area",
        "-frames:v", "20", "-threads", "1", "-f", "image2pipe", "-c:v", "ppm", "-"
    ], timeout=35)
except (OSError, subprocess.SubprocessError):
    sys.exit(2)

frames, thumbs = [], []
while raw:
    magic, dims, depth, raw = raw.split(b"\n", 3)
    assert magic == b"P6" and depth == b"255"
    w, h = map(int, dims.split())
    size = w*h*3
    image = np.frombuffer(raw[:size], np.uint8).reshape(h, w, 3)
    raw = raw[size:]
    gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    boxes = detector.detectMultiScale(cv2.equalizeHist(gray), 1.1, 5, minSize=(24, 24))
    boxes = sorted(boxes, key=lambda b: b[0])
    frames.append([[(x+a/2)/w, (y+b/2)/h, a/w, b/h] for x,y,a,b in boxes])
    if thumbnails == "yes" and not thumbs:
        for x,y,a,b in boxes:
            face = cv2.resize(gray[y:y+b, x:x+a], (64,64))
            thumbs.append(base64.b64encode(cv2.imencode(".jpg", face)[1]).decode())
print(json.dumps(dict(frames=frames, thumbs=thumbs)))
