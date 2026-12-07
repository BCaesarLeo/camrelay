# follow_light.py: lets the kiosk's room-light white balance follow the room through the day.
#
# develop.applescript sets one white balance for every RAW shot taken without flash (storage/look/wb.txt). A room's
# light is not constant: on 2026-12-06 (continuous light plus daylight that fades) a grey wall behind the set read
# Lab b +3, +6, +1, -2, 0, +4, +6, +10 at one fixed kelvin in half-hour steps, and the photographer asked "is
# everything turning yellow". So this reads a patch of plain wall in each newly developed photo and moves the kelvin
# in wb.txt a small step toward the value that keeps the patch as warm as it was when the look was approved.
#
# It runs only while storage/look/wb-follow.txt exists (three lines; words after the numbers are ignored):
#     6.4                    how warm the patch should read (Lab b; about +1.3 is neutral grey, +6.4 "a bit warm")
#     0.30 0.40 0.10 0.22    the patch: left, right, top, bottom, as shares of the frame
#     2850 3700              the kelvin stays between these
# The patch and the goal belong to one set in one room: take both from a photo the photographer approved there
# (--read below), and delete the file for another room. The plain-wall test was tuned on a mid to dark grey wall.
#
#   follow_light.py --wait-dir <job folder> --look <look folder> --kelvin <kelvin the photo was developed at>
#       the kiosk's way: waits for Capture One's export to land in the folder, reads it, never changes it.
#       One JSON line per photo on stdout (develop.applescript appends it to /tmp/cam-light.log).
#   follow_light.py --read <photo.jpg> [--patch "l r t b"]
#       prints what the patch reads in that photo, to choose the goal.
#
# It moves at most 40 K per photo (no visible step inside one family's photos), needs three readings within 15
# minutes, leaves the value alone within 1 unit of the goal, and skips a photo where somebody stands in front of
# the patch or the patch is not plain. First afternoon live: the patch was readable in 30 of 153 photos and the
# kelvin moved between 3209 and 3300.
import json, os, sys, time, cv2, numpy as np

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
YUNET = os.path.join(REPO, "assets", "face", "yunet.onnx")
K_STEP = 40.0     # most the kelvin moves for one photo
K_PER_B = 15.0    # kelvin for one unit of b on the patch (measured around 3000 to 3600 K)
B_PER_K = 0.02    # ... and the other way, to compare readings taken at different kelvin
HOLD = 1.0        # no move while the patch is this close to the goal

def find_faces(im):
    H, W = im.shape[:2]; sm = cv2.resize(im, (1500, round(1500 * H / W)), interpolation=cv2.INTER_AREA)
    det = cv2.FaceDetectorYN.create(YUNET, "", (sm.shape[1], sm.shape[0]), 0.75, 0.3, 50)
    _, found = det.detect(sm)
    return [dict(cx=(f[0] + f[2] / 2) / sm.shape[1], cy=(f[1] + f[3] / 2) / sm.shape[0], w=f[2] / sm.shape[1])
            for f in ([] if found is None else found) if f[2] / sm.shape[1] >= 0.025]

def wall_b(im, faces, patch):
    """Lab b of the patch, or None: a head (with hair) in or beside it, or it is not plain wall."""
    x0, x1, y0, y1 = patch; H, W = im.shape[:2]
    for f in faces:
        if x0 - 1.4 * f["w"] <= f["cx"] <= x1 + 1.4 * f["w"] and f["cy"] - 1.8 * f["w"] * W / H < y1: return None
    sm = cv2.resize(im[int(H * y0):int(H * y1), int(W * x0):int(W * x1)], None, fx=0.1, fy=0.1, interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(sm.astype(np.float32) / 255, cv2.COLOR_BGR2Lab).reshape(-1, 3)
    keep = (lab[:, 0] > 12) & (lab[:, 0] < 60) & (np.abs(lab[:, 1]) < 9)
    if keep.mean() < 0.7: return None
    q = lab[keep]
    if q[:, 0].std() > 9 or q[:, 2].std() > 4: return None
    return float(np.median(q[:, 2]))

def settings(look):
    lines = open(os.path.join(look, "wb-follow.txt")).read().splitlines()
    goal = float(lines[0].split()[0]); patch = tuple(float(v) for v in lines[1].split()[:4]); lo, hi = (float(v) for v in lines[2].split()[:2])
    if not (0 <= patch[0] < patch[1] <= 1 and 0 <= patch[2] < patch[3] <= 1 and lo < hi): raise ValueError("wb-follow.txt: patch or range")
    return goal, patch, (lo, hi)

def follow(b, kelvin_used, look, goal, k_range):
    """Keeps the last readings and moves wb.txt a small step. Returns what it did, for the log."""
    wb, state = os.path.join(look, "wb.txt"), os.path.join(look, "wb-follow-state.json")
    lines = open(wb).read().split(); k_now, tint = float(lines[0]), lines[1]
    recent = [r for r in (json.load(open(state)) if os.path.exists(state) else []) if time.time() - r[0] < 900][-7:]
    recent.append([time.time(), kelvin_used, b])
    with open(state + ".tmp", "w") as fh: json.dump(recent, fh)
    os.replace(state + ".tmp", state)
    if len(recent) < 3: return dict(k=round(k_now))
    off = float(np.median([r[2] - (r[1] - k_now) * B_PER_K for r in recent[-5:]])) - goal    # as if all were developed at k_now
    if abs(off) < HOLD: return dict(k=round(k_now), off=round(off, 1))
    k_new = min(max(k_now - min(max(off * K_PER_B, -K_STEP), K_STEP), k_range[0]), k_range[1])
    if round(k_new) != round(k_now):
        with open(wb + ".tmp", "w") as fh: fh.write(f"{round(k_new)}\n{tint}\n")
        os.replace(wb + ".tmp", wb)
    return dict(k=round(k_new), off=round(off, 1))

def wait_for_export(folder, seconds=25.0):
    """The one JPEG Capture One writes into the job's folder, once it is complete (size unchanged, ends like a JPEG)."""
    until = time.time() + seconds; last = (None, -1)
    while time.time() < until:
        names = sorted(n for n in (os.listdir(folder) if os.path.isdir(folder) else []) if n.lower().endswith((".jpg", ".jpeg")))
        if names:
            f = os.path.join(folder, names[0]); size = os.path.getsize(f)
            if (f, size) == last and size > 2:
                with open(f, "rb") as fh:
                    fh.seek(-2, 2)
                    if fh.read(2) == b"\xff\xd9": return f
            last = (f, size)
        time.sleep(0.15)
    return None

if __name__ == "__main__":
    t0 = time.time()
    opt = lambda name: next((sys.argv[i + 1] for i, a in enumerate(sys.argv) if a == name and i + 1 < len(sys.argv)), None)
    if opt("--read"):
        im = cv2.imread(opt("--read")); patch = tuple(float(v) for v in (opt("--patch") or "0.30 0.40 0.10 0.22").split())
        b = wall_b(im, find_faces(im), patch)
        print("the patch is covered or not plain wall in this photo" if b is None else f"patch reads b {b:+.1f}")
        sys.exit(0)
    out = dict(when=time.strftime("%H:%M:%S"))
    try:
        look = opt("--look"); goal, patch, k_range = settings(look)
        src = wait_for_export(opt("--wait-dir")); waited = time.time() - t0
        if not src: raise RuntimeError("no export appeared in time")
        im = cv2.imread(src); b = wall_b(im, find_faces(im), patch)
        out.update(file=os.path.basename(src), wall=dict(b=None) if b is None else dict(b=round(b, 1), **follow(b, float(opt("--kelvin")), look, goal, k_range)),
                   waited=round(waited, 2), seconds=round(time.time() - t0 - waited, 2))
    except Exception as err: out.update(error=str(err)[:120])
    print(json.dumps(out))
