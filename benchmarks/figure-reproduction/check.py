"""Check the two-panel reference exercise against a text-preserving SVG (Python 3.8+)."""

import argparse
import csv
import json
import math
import re
import statistics
import sys
import xml.etree.ElementTree as ET
from pathlib import Path


NUMBER = r"[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?"
IDENTITY = (1, 0, 0, 1, 0, 0)
COLORS = {"Control": "#4477aa", "Treated": "#cc6677"}
MAX_BYTES = 2_000_000


def numbers(value):
    result = [float(number) for number in re.findall(NUMBER, value)]
    if not all(math.isfinite(number) for number in result):
        raise ValueError("Non-finite SVG coordinate")
    return result


def multiply(left, right):
    a, b, c, d, e, f = left
    g, h, i, j, k, l = right
    return a*g+c*h, b*g+d*h, a*i+c*j, b*i+d*j, a*k+c*l+e, b*k+d*l+f


def transform(value):
    matrix = IDENTITY
    for name, args in re.findall(r"([a-zA-Z]+)\s*\(([^)]*)\)", value):
        v = numbers(args)
        if name == "translate" and len(v) in (1, 2):
            local = (1, 0, 0, 1, v[0], v[1] if len(v) == 2 else 0)
        elif name == "scale" and len(v) in (1, 2):
            local = (v[0], 0, 0, v[-1], 0, 0)
        elif name == "rotate" and len(v) in (1, 3):
            cos, sin = math.cos(math.radians(v[0])), math.sin(math.radians(v[0]))
            x, y = v[1:] if len(v) == 3 else (0, 0)
            local = (cos, sin, -sin, cos, x-x*cos+y*sin, y-x*sin-y*cos)
        elif name == "matrix" and len(v) == 6:
            local = tuple(v)
        else:
            raise ValueError("Unsupported SVG transform: " + name)
        matrix = multiply(matrix, local)
    return matrix


def path_shape(path):
    # Common vector output: rectangles as M/L(or H/V)/Z, circular markers
    # as four or eight cubic Beziers. Reject other path grammars explicitly.
    commands = re.findall(r"([a-df-zA-DF-Z])([^a-df-zA-DF-Z]*)", path)
    if not commands or commands[-1][0].upper() != "Z":
        return None
    vertices = []
    x = y = 0
    curved = False
    for command, args in commands:
        c = command.upper()
        if c == "Z":
            continue
        stride = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6}.get(c)
        values = numbers(args)
        if not stride or not values or len(values) % stride:
            return None
        for index in range(0, len(values), stride):
            p = values[index:index+stride]
            xx = x if c == "V" else (x if command.islower() else 0) + (p[0] if c == "H" else p[-2])
            yy = y if c == "H" else (y if command.islower() else 0) + p[-1]
            vertices.append((xx, yy))
            x, y = xx, yy
        curved |= c == "C"
    if not vertices:
        return None
    if curved and all(c.upper() in ("M", "C", "Z") for c, _ in commands):
        return "dot", vertices
    xs, ys = {p[0] for p in vertices}, {p[1] for p in vertices}
    if len(xs) == len(ys) == 2 and len(set(vertices)) == 4:
        return "bar", vertices
    return "other", vertices


def chromatic(value):
    color = value.strip().lower()
    if len(color) == 4 and color.startswith("#"):
        color = "#" + "".join(c+c for c in color[1:])
    if re.fullmatch("#[0-9a-f]{6}", color):
        rgb = [int(color[n:n+2], 16) for n in (1, 3, 5)]
        if max(rgb) - min(rgb) >= 24:
            return color
    return None


def read_svg(path):
    with path.open("rb") as file:
        payload = file.read(MAX_BYTES + 1)
    if (len(payload) > MAX_BYTES or b"<!ENTITY" in payload.upper() or b"\0" in payload
            or b"<?xml-stylesheet" in payload.lower()):
        raise ValueError("Use a UTF-8 SVG under 2 MB without XML entities")
    root = ET.fromstring(payload)
    if root.tag != "{http://www.w3.org/2000/svg}svg":
        raise ValueError("Expected an SVG document")
    for element in root.iter():
        name = element.tag.rsplit("}", 1)[-1].lower()
        if name in {"script", "foreignobject", "image", "animate", "animatetransform", "set"}:
            raise ValueError("Expected static vector geometry and text")
        for key, value in element.attrib.items():
            key = key.rsplit("}", 1)[-1].lower()
            if key.startswith("on") or (key in ("href", "src") and not value.startswith("#")):
                raise ValueError("External resources and interactive SVG are unsupported")
        style = (element.text or "") if name == "style" else element.get("style", "")
        if "@import" in style.lower() or any(not value.strip(" '\"").startswith("#")
                                              for value in re.findall(r"url\(([^)]*)\)", style, re.I)):
            raise ValueError("External CSS resources are unsupported")
    view = numbers(root.get("viewBox", ""))
    if len(view) != 4 or min(view[2:]) <= 0:
        raise ValueError("Expected a positive SVG viewBox")
    left, top, width, height = view
    ids = {n.get("id"): n for n in root.iter() if n.get("id")}
    labels, marks = [], []
    visits = 0

    def visit(node, parent, inherited, depth):
        nonlocal visits
        visits += 1
        if depth > 64 or visits > 50000:
            raise ValueError("SVG scene is too complex")
        kind = node.tag.rsplit("}", 1)[-1]
        if kind not in {"svg", "g", "a", "use", "path", "polyline", "line", "polygon", "circle", "ellipse", "rect", "text"}:
            return
        style = {**inherited, **node.attrib}
        for rule in node.get("style", "").split(";"):
            if ":" in rule:
                key, value = rule.split(":", 1)
                style[key.strip()] = value.strip()
        if (style.get("display", "").strip() == "none" or style.get("visibility", "").strip() == "hidden"
                or float(style.get("opacity", 1)) <= 0):
            return
        matrix = multiply(parent, transform(node.get("transform", "")))

        def coord(name):
            return float(node.get(name, "0"))

        def point(x, y):
            a, b, c, d, e, f = matrix
            return ((a*x+c*y+e-left)/width, (b*x+d*y+f-top)/height)

        if kind == "use":
            href = node.get("href") or node.get("{http://www.w3.org/1999/xlink}href", "")
            if href.startswith("#") and href[1:] in ids:
                offset = (1, 0, 0, 1, coord("x"), coord("y"))
                visit(ids[href[1:]], multiply(matrix, offset), style, depth+1)
            return
        if kind in ("svg", "g", "a"):
            for child in node:
                visit(child, matrix, style, depth+1)
            return
        invisible_fill = float(style.get("fill-opacity", 1)) <= 0 or style.get("fill", "").strip() == "none"
        if kind == "text":
            if invisible_fill:
                return
            x, y = point(coord("x"), coord("y"))
            labels.append((" ".join("".join(node.itertext()).split()), x, y))
            return
        color = None if invisible_fill else chromatic(style.get("fill", ""))
        stroke = chromatic(style.get("stroke", "")) if float(style.get("stroke-opacity", 1)) > 0 else None
        if kind in ("line", "polyline") or (kind == "path" and not node.get("d", "").strip().lower().endswith("z")):
            # Matplotlib and svglite emit absolute line segments for connected series.
            if not stroke:
                return
            color = stroke
            if kind == "line":
                points = [(coord("x1"), coord("y1")), (coord("x2"), coord("y2"))]
            else:
                data = node.get("points", "") if kind == "polyline" else node.get("d", "")
                if kind == "path" and re.search(r"[a-df-zA-DF-KN-Z]", data):
                    return
                values = numbers(data)
                points = list(zip(values[::2], values[1::2]))
            shape = ("line", points) if len(points) > 1 else None
        elif not color:
            return
        elif kind in ("circle", "ellipse"):
            x, y = coord("cx"), coord("cy")
            rx, ry = (coord("r"), coord("r")) if kind == "circle" else (coord("rx"), coord("ry"))
            shape = "dot", [(x-rx, y), (x+rx, y), (x, y-ry), (x, y+ry)]
        elif kind == "rect":
            x, y, w, h = coord("x"), coord("y"), coord("width"), coord("height")
            shape = "bar", [(x, y), (x+w, y), (x+w, y+h), (x, y+h)]
        elif kind == "polygon":
            values = numbers(node.get("points", ""))
            points = list(zip(values[::2], values[1::2]))
            shape = ("other", points) if len(points) >= 3 else None
        else:
            shape = path_shape(node.get("d", ""))
        if shape:
            xs, ys = zip(*(point(x, y) for x, y in shape[1]))
            w, h = max(xs)-min(xs), max(ys)-min(ys)
            if shape[0] == "dot" and not (0.5*h < w*width/height < 2*h and 0 < h < .1):
                return
            if (shape[0] == "line" and w > .03) or (w > 0 and h > 0):
                marks.append((shape[0], color, (min(xs)+max(xs))/2, min(ys), max(ys)))

    visit(root, IDENTITY, {}, 0)
    if not labels:
        raise ValueError("Expected selectable SVG text; export with fonts as text")
    return labels, marks, width/height


def calibration(labels, axis, marks):
    """Locate a bottom/left row of numeric tick labels and fit value → coordinate."""
    if not marks:
        return None
    if len(marks) > 100:
        raise ValueError("Expected at most 100 data marks per panel")
    min_x, max_y = min(mark[2] for mark in marks), max(mark[4] for mark in marks)
    ticks = []
    for text, x, y in labels:
        text = text.replace("−", "-")
        if not re.fullmatch(NUMBER, text):
            continue
        if axis == "x" and y > max_y:
            ticks.append((float(text), x, y))
        if axis == "y" and x < min_x:
            ticks.append((float(text), y, x))
    if len(ticks) > 100:
        raise ValueError("Expected at most 100 numeric ticks per axis")
    for group in sorted(([p for p in ticks if abs(p[2]-q[2]) < .008] for q in ticks), key=len, reverse=True):
        if len(group) < 2:
            continue
        low, high = min(group), max(group)
        if high[0] == low[0]:
            continue
        slope = (high[1]-low[1])/(high[0]-low[0])
        intercept = low[1]-slope*low[0]
        if ((axis == "x" and slope > 0) or (axis == "y" and slope < 0)) and all(
                abs(slope*v + intercept - p) < .018 for v, p, _ in group):
            return lambda v: slope*v + intercept
    return None


def evaluate(path):
    labels, marks, aspect = read_svg(path)
    with Path(__file__).with_name("data.csv").open() as file:
        rows = list(csv.DictReader(file))
    panels = []
    for index, panel in enumerate(("A", "B")):
        left = index/2
        texts = [(s, x, y) for s, x, y in labels if left <= x < left+.5 and 0 <= y <= 1]
        shapes = [m for m in marks if left <= m[2] < left+.5 and 0 <= m[3] <= m[4] <= 1]
        expected = "dot" if panel == "A" else "bar"
        target = [m for m in shapes if m[0] == expected]
        x_title, y_title = ("Time (h)", "Response (AU)") if index == 0 else ("Group", "Mean response (AU)")
        checks = {
            "layout": 1.5 <= aspect <= 2.5 and any(s == panel and y < .3 for s, x, y in texts),
            "axes": (any(s == x_title and y > .65 for s, x, y in texts) and
                     any(s == y_title and x < left+.15 for s, x, y in texts)),
            "marks": len(shapes) == len(target) == (6 if index == 0 else 2),
        }
        y_scale = calibration(texts, "y", target)
        x_scale = calibration(texts, "x", target) if index == 0 else None
        groups_ok, values_ok = [], []
        for name, color in COLORS.items():
            series = [(float(r["time_h"]), float(r["response_au"])) for r in rows if r["group"] == name]
            group = sorted((m for m in target if m[1] == color), key=lambda m: m[2])
            if index == 0:
                groups_ok.append(len(group) == len(series))
                values_ok.append(bool(x_scale and y_scale and len(group) == len(series) and all(
                    abs(x_scale(t)-m[2]) < .018 and abs(y_scale(v)-(m[3]+m[4])/2) < .026
                    for (t, v), m in zip(series, group))))
            else:
                groups_ok.append(len(group) == 1 and any(s == name and abs(x-group[0][2]) < .035
                                 and y > group[0][4] for s, x, y in texts))
                mean = statistics.mean(v for t, v in series)
                values_ok.append(bool(y_scale and len(group) == 1 and abs(y_scale(mean)-group[0][3]) < .026
                                      and abs(y_scale(0)-group[0][4]) < .026))
        checks.update(groups=all(groups_ok), data=all(values_ok))
        panels.append({"id": panel, "expected": "scatter" if index == 0 else "bar", "checks": checks})
    return {"passed": all(all(p["checks"].values()) for p in panels), "panels": panels}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path, help="SVG generated for the supplied CSV")
    try:
        result = evaluate(parser.parse_args().candidate)
    except (ET.ParseError, ValueError, OSError, OverflowError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    sys.exit(0 if result["passed"] else 1)
