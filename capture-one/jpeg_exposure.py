#!/usr/bin/env python
"""Exposure and highlight values for one camera JPEG, from the brightness of its faces.

    jpeg_exposure.py <camera jpeg> <base exposure> <base highlights> <target face L>

Prints "<exposure><tab><highlights>" for develop.applescript. The camera's auto ISO meters the
whole frame, so a family in dark clothes comes out bright and a large group at a small aperture
dark (2026-12-20, fireplace room without lamps: faces from L 37 to L 73 in one hour). The exposure
moves the middle face toward the target, never the brightest face above L 70: at most 0.5 stop up
(the photographer on a +0.6 lift: "are you boosting highlights too much") and 0.8 down; the more a
photo is lifted the further its highlights are held back. No face found: the base values. Any error: exit 1, and the caller keeps the base values.
"""
import os, sys
import cv2
import numpy as np

L_PER_STOP = 14.0   # measured that day: +0.4 stop raised faces by 5 to 6 L, +0.6 by about 9
MAX_FACE_L = 70.0
LIMIT_UP = 0.5
LIMIT_DOWN = 0.8

def main():
    src, base_e, base_h, target = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), float(sys.argv[4])
    im = cv2.imread(src, cv2.IMREAD_REDUCED_COLOR_4)
    if im is None:
        return 1
    h, w = im.shape[:2]
    model = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets", "face", "yunet.onnx")
    det = cv2.FaceDetectorYN.create(model, "", (w, h), 0.7)
    _, faces = det.detect(im)
    lab = cv2.cvtColor(im.astype(np.float32) / 255, cv2.COLOR_BGR2Lab)
    levels = []
    if faces is not None:
        for f in faces:
            x, y, fw, fh = [int(v) for v in f[:4]]
            if fw < w * 0.012:
                continue
            patch = lab[max(0, y + int(.30 * fh)):y + int(.65 * fh), max(0, x + int(.25 * fw)):x + int(.75 * fw), 0]
            if patch.size > 20:
                levels.append(float(patch.mean()))
    if not levels:
        print("%.2f\t%.0f" % (base_e, base_h))
        return 0
    mid, top = float(np.median(levels)), max(levels)
    e = (target - mid) / L_PER_STOP
    e = min(e, (MAX_FACE_L - top) / L_PER_STOP)
    e = max(-LIMIT_DOWN, min(LIMIT_UP, e))
    e = round(e * 20) / 20.0
    hi = base_h
    if e > 0:
        hi = max(-100.0, base_h - 50.0 * e)
    elif e < -0.2:
        hi = min(base_h, -70.0)
    print("%.2f\t%.0f" % (e, hi))
    return 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        sys.exit(1)
