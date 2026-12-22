"""MobileNet V2 的本地推理入口。只从 stdin 读取多帧 RGB。"""
import json
import sys

import cv2
import numpy as np

cv2.setNumThreads(2)
if len(sys.argv) == 1:
    sys.exit(0)

frame = np.frombuffer(sys.stdin.buffer.read(), np.uint8).reshape(-1, 224, 224, 3)
pixels = frame.astype(np.float32) / 255
pixels -= np.array([0.485, 0.456, 0.406], np.float32)
pixels /= np.array([0.229, 0.224, 0.225], np.float32)
net = cv2.dnn.readNetFromONNX(sys.argv[1])
# 模型固定 batch=1。在同一进程复用网络。
def predict(pixel):
    net.setInput(pixel.transpose(2, 0, 1)[None])
    scores = net.forward().reshape(1000)
    probs = np.exp(scores - scores.max())
    return probs / probs.sum()

# 对 ImageNet 1000 类中与旅行剪辑相关的类别合并置信度。
groups = {
    "海边": [460, 973, 976, 977, 978],
    "山景": [970, 972, 974, 979, 980],
    "湖泊": [975],
    "建筑": [483, 497, 500, 562, 663, 668, 698, 821, 832, 839, 900],
    "美食": [415, 762, *range(924, 958), *range(959, 970)],
    "交通": [404, 405, 466, 468, 547, 820, 829],
    "船只": [449, 472, 510, 554, 625, 724, 814],
    "花草": [984, 985, 986, 988],
}
def label(row):
    rank = sorted(((float(row[ids].sum()), k) for k, ids in groups.items()), reverse=True)
    score, tag = rank[0]
    return tag if score >= 0.18 and score >= 1.3 * rank[1][0] else None

print(json.dumps([label(predict(pixel)) for pixel in pixels]))
