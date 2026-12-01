"""Check the two-panel reference exercise against a text-preserving SVG (Python 3.8+)."""

import argparse
import csv
import json
import math
import re
import statistics
import sys
import xml.etree.ElementTree as ET
from operator import itemgetter
from pathlib import Path
from typing import NamedTuple


NUMBER = r"[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?"
IDENTITY = (1, 0, 0, 1, 0, 0)
COLORS = {"Control": "#4477aa", "Treated": "#cc6677"}
MAX_BYTES = 2_000_000
MAX_STROKE_SEGMENTS = 100_000
GEOMETRY_EPSILON = .001
MAX_INWARD_TICK_FRACTION = .04
TIME_TOLERANCE_H = .03
RESPONSE_TOLERANCE_AU = .10


class PlotArea(NamedTuple):
    left: float
    top: float
    right: float
    bottom: float

    def contains(self, x, y):
        return (self.left-GEOMETRY_EPSILON <= x <= self.right+GEOMETRY_EPSILON
                and self.top-GEOMETRY_EPSILON <= y <= self.bottom+GEOMETRY_EPSILON)


class Mark(NamedTuple):
    kind: str
    color: str
    left: float
    right: float
    top: float
    bottom: float

    @property
    def x(self):
        return (self.left + self.right) / 2

    def in_plot(self, area):
        if not (area.contains(self.x, self.top) and area.contains(self.x, self.bottom)):
            return False
        # Matplotlib emits a filled rectangle exactly under each set of axes.
        return not (self.kind == "bar" and close(self.left, area.left) and close(self.right, area.right)
                    and close(self.top, area.top) and close(self.bottom, area.bottom))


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


def paint_color(value):
    """Return a visible paint; normalize RGB channels for group matching."""
    value = value.strip().lower()
    if value in ("", "none", "transparent"):
        return None
    if re.fullmatch(r"#[0-9a-f]{3,4}", value):
        value = "#" + "".join(c+c for c in value[1:])
    if re.fullmatch(r"#[0-9a-f]{8}", value):
        return value[:7] if value[7:] != "00" else None
    match = re.fullmatch(r"rgba?\(([^()]*)\)", value)
    if match:
        fields = re.split(r"\s*[,/]\s*|\s+", match[1].strip())
        if len(fields) in (3, 4) and all(re.fullmatch(NUMBER + "%?", v) for v in fields):
            if len(fields) == 4 and float(fields[3].rstrip("%")) <= 0:
                return None
            channels = [float(v[:-1]) * 255 / 100 if v.endswith("%") else float(v) for v in fields[:3]]
            return "#" + "".join(f"{round(min(255, max(0, v))):02x}" for v in channels)
    return value


def curve_steps(acceleration):
    # Linear interpolation error is bounded by max |f''| / (8 * steps²).
    # Work in normalized coordinates: excessive subdivisions can make each
    # segment of a genuinely visible short curve smaller than the geometry tolerance.
    steps = max(1, math.ceil(math.sqrt(acceleration / (4 * GEOMETRY_EPSILON))))
    if steps > 512:
        raise ValueError("SVG curve exceeds the supported plotting scale")
    return steps


def bezier_points(controls, project):
    projected = [project(*p) for p in controls]
    degree = len(controls) - 1
    bend = max(abs(a[axis] - 2*b[axis] + c[axis])
               for a, b, c in zip(projected, projected[1:], projected[2:]) for axis in (0, 1))
    steps = curve_steps(degree * (degree-1) * bend)
    # de Casteljau interpolation works for both quadratic and cubic Béziers.
    for step in range(1, steps + 1):
        t = step / steps
        points = controls
        while len(points) > 1:
            points = [((1-t)*x + t*u, (1-t)*y + t*v) for (x, y), (u, v) in zip(points, points[1:])]
        yield points[0]


def arc_points(start, end, args, project):
    """Convert an SVG elliptical arc from endpoint to center parameterization."""
    rx, ry = abs(args[0]), abs(args[1])
    if not rx or not ry or start == end:
        yield end
        return
    phi = math.radians(args[2] % 360)
    cos, sin = math.cos(phi), math.sin(phi)
    dx, dy = (start[0]-end[0])/2, (start[1]-end[1])/2
    u, v = (cos*dx + sin*dy)/rx, (-sin*dx + cos*dy)/ry
    length = math.hypot(u, v)
    if length > 1:
        rx, ry, u, v, length = rx*length, ry*length, u/length, v/length, 1
    if length == 0:
        yield end
        return
    factor = math.sqrt(max(0, 1-length**2)) / length
    large, sweep = bool(args[3]), bool(args[4])
    if large == sweep:
        factor = -factor
    cu, cv = factor*v, -factor*u
    start_angle = math.atan2(v-cv, u-cu)
    delta = math.atan2(-v-cv, -u-cu) - start_angle
    delta = delta % math.tau if sweep else -(-delta % math.tau)
    origin = project(0, 0)
    major, minor = project(rx*cos, rx*sin), project(-ry*sin, ry*cos)
    radius = max(math.hypot(major[i]-origin[i], minor[i]-origin[i]) for i in (0, 1))
    steps = curve_steps(radius * delta**2)
    for i in range(1, steps):
        angle = start_angle + delta*i/steps
        x, y = rx*(cu+math.cos(angle)), ry*(cv+math.sin(angle))
        yield ((start[0]+end[0])/2 + cos*x - sin*y, (start[1]+end[1])/2 + sin*x + cos*y)
    yield end


def path_strokes(path, filled, project):
    """Sample painted paths without inventing connections between subpaths."""
    paths = []
    run = []
    position = (0, 0)
    last_command = ""
    last_control = position
    point_count = 0
    for command, args in re.findall(r"([a-df-zA-DF-Z])([^a-df-zA-DF-Z]*)", path):
        c = command.upper()
        if c == "Z":
            if run:
                position = run[0]
                run.append(position)
                retraced = all(p[0] == position[0] for p in run) or all(p[1] == position[1] for p in run)
                if not filled or retraced:
                    paths.append(run)
            run = []
            last_command = c
            continue
        stride = {"M": 2, "L": 2, "H": 1, "V": 1, "C": 6, "S": 4, "Q": 4, "T": 2, "A": 7}.get(c)
        values = numbers(args)
        if not stride or not values or len(values) % stride:
            raise ValueError("Unsupported SVG stroke path")
        for i in range(0, len(values), stride):
            p = values[i:i+stride]
            x, y = position
            dx, dy = position if command.islower() else (0, 0)
            if c == "V":
                end = (x, p[0]+dy)
            elif c == "H":
                end = (p[0]+dx, y)
            else:
                end = (p[-2]+dx, p[-1]+dy)
            if c == "M" and i == 0:
                if len(run) > 1:
                    paths.append(run)
                run = [end]
            else:
                if not run:
                    run = [position]
                before = len(run)
                if c in ("C", "S", "Q", "T"):
                    cubic = c in ("C", "S")
                    if c in ("C", "Q"):
                        first = (p[0]+dx, p[1]+dy)
                    elif last_command in (("C", "S") if cubic else ("Q", "T")):
                        first = (2*x-last_control[0], 2*y-last_control[1])
                    else:
                        first = position
                    last_control = (p[-4]+dx, p[-3]+dy) if cubic else first
                    controls = [position, first, last_control, end] if cubic else [position, first, end]
                    run.extend(bezier_points(controls, project))
                elif c == "A":
                    run.extend(arc_points(position, end, p, project))
                else:
                    run.append(end)
                point_count += len(run) - before
                if point_count > MAX_STROKE_SEGMENTS:
                    raise ValueError("SVG scene has too many stroke segments")
            position, last_command = end, c
    if len(run) > 1:
        paths.append(run)
    return paths


def stroke_segments(points):
    """Coalesce successive collinear axis segments, including retraced runs."""
    i = 0
    while i + 1 < len(points):
        start = i
        a, b = points[i:i+2]
        i += 1
        if a == b:
            continue
        if math.isclose(a[0], b[0], abs_tol=1e-12):
            fixed = 0
        elif math.isclose(a[1], b[1], abs_tol=1e-12):
            fixed = 1
        else:
            yield a, b
            continue
        while i + 1 < len(points) and math.isclose(a[fixed], points[i+1][fixed], abs_tol=1e-12):
            i += 1
        along = itemgetter(1-fixed)
        run = points[start:i+1]
        yield min(run, key=along), max(run, key=along)


def svglite_paints(styles):
    """Read the simple geometry paint defaults emitted by svglite."""
    defaults = {}
    for style in styles:
        for selectors, block in re.findall(r"([^{}]+)\{([^{}]*)\}", style):
            paints = dict(re.findall(r"(?:^|;)\s*(fill|stroke)\s*:\s*([^;]+)", block))
            for selector in selectors.split(","):
                match = re.fullmatch(r"\s*\.svglite\s+(line|polyline|path|polygon|rect|circle|ellipse)\s*", selector)
                if match:
                    defaults.setdefault(match[1], {}).update(paints)
    return defaults


def read_svg(path):
    with path.open("rb") as file:
        payload = file.read(MAX_BYTES + 1)
    if (len(payload) > MAX_BYTES or b"<!ENTITY" in payload.upper() or b"\0" in payload
            or b"<?xml-stylesheet" in payload.lower()):
        raise ValueError("Use a UTF-8 SVG under 2 MB without XML entities")
    root = ET.fromstring(payload)
    if root.tag != "{http://www.w3.org/2000/svg}svg":
        raise ValueError("Expected an SVG document")
    styles = []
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
        if name == "style":
            styles.append(style)
    default_paints = svglite_paints(styles)
    view = numbers(root.get("viewBox", ""))
    if len(view) != 4 or min(view[2:]) <= 0:
        raise ValueError("Expected a positive SVG viewBox")
    left, top, width, height = view
    ids = {n.get("id"): n for n in root.iter() if n.get("id")}
    labels, marks, strokes = [], [], []
    visits = 0

    def visit(node, parent, inherited, depth, svglite=False):
        nonlocal visits
        visits += 1
        if depth > 64 or visits > 50000:
            raise ValueError("SVG scene is too complex")
        kind = node.tag.rsplit("}", 1)[-1]
        if kind not in {"svg", "g", "a", "use", "path", "polyline", "line", "polygon", "circle", "ellipse", "rect", "text"}:
            return
        svglite = svglite or "svglite" in node.get("class", "").split()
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

        def rect_coord(name, span):
            value = node.get(name, "0")
            return float(value[:-1])*span/100 if value.endswith("%") else float(value)

        def point(x, y):
            a, b, c, d, e, f = matrix
            return ((a*x+c*y+e-left)/width, (b*x+d*y+f-top)/height)

        if kind == "use":
            href = node.get("href") or node.get("{http://www.w3.org/1999/xlink}href", "")
            if href.startswith("#") and href[1:] in ids:
                offset = (1, 0, 0, 1, coord("x"), coord("y"))
                visit(ids[href[1:]], multiply(matrix, offset), style, depth+1, svglite)
            return
        if kind in ("svg", "g", "a"):
            for child in node:
                visit(child, matrix, style, depth+1, svglite)
            return
        defaults = default_paints.get(kind, {}) if svglite else {}
        color = paint_color(style.get("fill", defaults.get("fill", "black")))
        if float(style.get("fill-opacity", 1)) <= 0:
            color = None
        if kind == "text":
            if color is None:
                return
            x, y = point(coord("x"), coord("y"))
            labels.append((" ".join("".join(node.itertext()).split()), x, y))
            return
        stroke = paint_color(style.get("stroke", defaults.get("stroke", "none")))
        width_spec = re.fullmatch(f"({NUMBER})(?:[a-zA-Z]+|%)?", style.get("stroke-width", "1").strip())
        has_stroke = (stroke is not None and float(style.get("stroke-opacity", 1)) > 0
                      and (not width_spec or float(width_spec[1]) > 0))
        if has_stroke and kind in ("line", "polyline", "path"):
            if kind == "line":
                paths = [[(coord("x1"), coord("y1")), (coord("x2"), coord("y2"))]]
            elif kind == "polyline":
                values = numbers(node.get("points", ""))
                paths = [list(zip(values[::2], values[1::2]))]
            else:
                paths = path_strokes(node.get("d", ""), filled=color is not None, project=point)
            for points in paths:
                strokes.extend(stroke_segments([point(x, y) for x, y in points]))
                if len(strokes) > MAX_STROKE_SEGMENTS:
                    raise ValueError("SVG scene has too many stroke segments")
        if kind in ("line", "polyline") or (kind == "path" and not node.get("d", "").strip().lower().endswith("z")):
            return
        if color is None:
            # A stroke-only primitive is still visible and counts as geometry.
            # Its outline cannot supply the required solid group fill.
            if not has_stroke or kind not in ("circle", "ellipse", "rect", "polygon"):
                return
            color = "unfilled"
        if kind in ("circle", "ellipse"):
            x, y = coord("cx"), coord("cy")
            rx, ry = (coord("r"), coord("r")) if kind == "circle" else (coord("rx"), coord("ry"))
            shape = "dot", [(x-rx, y), (x+rx, y), (x, y-ry), (x, y+ry)]
        elif kind == "rect":
            x, y = rect_coord("x", width), rect_coord("y", height)
            w, h = rect_coord("width", width), rect_coord("height", height)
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
            mark_kind = shape[0]
            if mark_kind == "dot" and not (0.5*h < w*width/height < 2*h and 0 < h < .1):
                mark_kind = "other"
            if w > 0 and h > 0:
                marks.append(Mark(mark_kind, color, min(xs), max(xs), min(ys), max(ys)))

    visit(root, IDENTITY, {}, 0)
    if not labels:
        raise ValueError("Expected selectable SVG text; export with fonts as text")
    return labels, marks, strokes, width/height


def close(first, second):
    return abs(first-second) <= GEOMETRY_EPSILON


def axis_segments(strokes):
    """Segment form is (fixed coordinate, lower end, upper end)."""
    horizontal, vertical = [], []
    for (x1, y1), (x2, y2) in strokes:
        if close(y1, y2) and not close(x1, x2):
            horizontal.append(((y1+y2)/2, min(x1, x2), max(x1, x2)))
        elif close(x1, x2) and not close(y1, y2):
            vertical.append(((x1+x2)/2, min(y1, y2), max(y1, y2)))
    return horizontal, vertical


def plot_area(strokes, panel_left):
    """Find the lower-left joined spines of a conventional linear plot."""
    horizontal, vertical = strokes
    bottoms = [line for line in horizontal
               if line[0] > .55 and panel_left <= line[1] < line[2] <= panel_left+.5 and line[2]-line[1] >= .12]
    sides = [line for line in vertical if panel_left <= line[0] < panel_left+.5 and line[2]-line[1] >= .22]
    if len(bottoms) > 100 or len(sides) > 100:
        raise ValueError("Too many possible axis strokes in a panel")
    return max((PlotArea(x0, top, right, bottom) for bottom, left, right in bottoms for x0, top, lower in sides
                if close(left, x0) and close(bottom, lower)),
               key=lambda area: (area.right-area.left)*(area.bottom-area.top), default=None)


def axial_data_stroke(position, lo, hi, side_min, side_max, start, end):
    """Check the visible span along one axis, including strokes entering the plot."""
    if not side_min + GEOMETRY_EPSILON < position < side_max - GEOMETRY_EPSILON:
        return False  # outside the plot or coincident with a spine
    visible_span = min(end, hi) - max(start, lo)
    if visible_span <= GEOMETRY_EPSILON:
        return False
    touches_start, touches_end = lo <= start + GEOMETRY_EPSILON, hi >= end - GEOMETRY_EPSILON
    if touches_start and touches_end:
        return False  # full grid line
    # Ticks can point into the plot. Their size is relevant only at the frame.
    return not ((touches_start or touches_end) and visible_span <= MAX_INWARD_TICK_FRACTION * (end-start))


def data_stroke(segment, area):
    (x1, y1), (x2, y2) = segment
    left, right = sorted((x1, x2))
    top, bottom = sorted((y1, y2))
    if close(left, right):
        return axial_data_stroke((left+right)/2, top, bottom, area.left, area.right, area.top, area.bottom)
    if close(top, bottom):
        return axial_data_stroke((top+bottom)/2, left, right, area.top, area.bottom, area.left, area.right)
    # For a diagonal, intersect the segment's parameter interval with the plot.
    x_enter, x_exit = sorted(((area.left-x1)/(x2-x1), (area.right-x1)/(x2-x1)))
    y_enter, y_exit = sorted(((area.top-y1)/(y2-y1), (area.bottom-y1)/(y2-y1)))
    inside = min(1, x_exit, y_exit) - max(0, x_enter, y_enter)
    return inside * max(right-left, bottom-top) > GEOMETRY_EPSILON


def calibration(labels, axis, area, segments):
    """Locate numeric ticks and map an SVG coordinate back to data units."""
    if not area:
        return None
    label_ticks = []
    for text, x, y in labels:
        text = text.replace("−", "-")
        if not re.fullmatch(NUMBER, text):
            continue
        if axis == "x" and area.bottom < y < area.bottom+.13 and area.left-.01 <= x <= area.right+.01:
            label_ticks.append((float(text), x, y))
        if axis == "y" and area.left-.10 < x < area.left and area.top-.03 <= y <= area.bottom+.035:
            label_ticks.append((float(text), y, x))
    if len(label_ticks) > 100:
        raise ValueError("Expected at most 100 numeric ticks per axis")
    edge = area.bottom if axis == "x" else area.left
    tick_strokes = [p for p, lo, hi in segments
                    if (close(edge, lo) or close(edge, hi)) and hi-lo < .07]
    for group in sorted(([p for p in label_ticks if abs(p[2]-q[2]) < .008] for q in label_ticks), key=len, reverse=True):
        if len(group) < 2:
            continue
        if axis == "y":
            # SVG text coordinates are baselines. If ticks are omitted, use
            # the bottom spine and the nearest bottom label to align the row.
            bottom_label = min((p for _, p, _ in group), key=lambda p: abs(p-area.bottom))
            baseline = bottom_label-area.bottom
            offset = baseline if 0 <= baseline <= .025 else 0
        else:
            offset = 0
        ticks = []
        for value, position, _ in group:
            nearby = [p for p in tick_strokes if abs(p-position) < (.006 if axis == "x" else .022)]
            target = position-offset
            ticks.append((value, min(nearby, key=lambda p: abs(p-target)) if nearby else target))
        low, high = min(ticks), max(ticks)
        if high[0] == low[0]:
            continue
        slope = (high[1]-low[1])/(high[0]-low[0])
        intercept = low[1]-slope*low[0]
        if ((axis == "x" and slope > 0) or (axis == "y" and slope < 0)) and all(
                abs(slope*v + intercept - p) < .006 for v, p in ticks):
            return lambda position: (position-intercept)/slope
    return None


def read_series(path):
    series = {name: [] for name in COLORS}
    with path.open(newline="", encoding="utf-8") as file:
        reader = csv.DictReader(file)
        if not {"group", "time_h", "response_au"}.issubset(reader.fieldnames or []):
            raise ValueError("CSV must contain group, time_h and response_au")
        for row in reader:
            group = row["group"]
            if group not in series or len(series[group]) >= 3:
                raise ValueError("Expected three observations each for Control and Treated")
            pair = float(row["time_h"] or ""), float(row["response_au"] or "")
            if not all(math.isfinite(v) for v in pair):
                raise ValueError("Expected finite numeric CSV values")
            series[group].append(pair)
    for points in series.values():
        if len({t for t, _ in points}) != 3:
            raise ValueError("Expected three distinct observation times per group")
        points.sort()
    return series


def evaluate(path, data=Path(__file__).with_name("data.csv")):
    series = read_series(data)
    labels, marks, strokes, aspect = read_svg(path)
    horizontal, vertical = axis_segments(strokes)
    panels = []
    for index, panel in enumerate(("A", "B")):
        left = index/2
        texts = [(s, x, y) for s, x, y in labels if left <= x < left+.5 and 0 <= y <= 1]
        area = plot_area((horizontal, vertical), left)
        shapes = [m for m in marks if area and m.in_plot(area)]
        expected = "dot" if panel == "A" else "bar"
        target = [m for m in shapes if m.kind == expected]
        x_title, y_title = ("Time (h)", "Response (AU)") if index == 0 else ("Group", "Mean response (AU)")
        checks = {
            "layout": 1.5 <= aspect <= 2.5 and any(s == panel and y < .3 for s, x, y in texts),
            "axes": (area is not None and any(s == x_title and y > .65 for s, x, y in texts) and
                     any(s == y_title and x < left+.15 for s, x, y in texts)),
            "marks": area is not None and len(shapes) == len(target) == (6 if index == 0 else 2)
                     and not any(data_stroke(stroke, area) for stroke in strokes),
        }
        y_scale = calibration(texts, "y", area, horizontal)
        x_scale = calibration(texts, "x", area, vertical) if index == 0 else None
        groups_ok, values_ok = [], []
        for name, color in COLORS.items():
            points = series[name]
            group = sorted((m for m in target if m.color == color), key=lambda m: m.x)
            if index == 0:
                groups_ok.append(len(group) == len(points))
                values_ok.append(bool(x_scale and y_scale and len(group) == len(points) and all(
                    abs(x_scale(m.x)-t) <= TIME_TOLERANCE_H
                    and abs(y_scale((m.top+m.bottom)/2)-v) <= RESPONSE_TOLERANCE_AU
                    for (t, v), m in zip(points, group))))
            else:
                groups_ok.append(len(group) == 1 and any(s == name and abs(x-group[0].x) < .035
                                 and y > group[0].bottom for s, x, y in texts))
                mean = statistics.mean(v for t, v in points)
                values_ok.append(bool(y_scale and len(group) == 1
                                      and abs(y_scale(group[0].top)-mean) <= RESPONSE_TOLERANCE_AU
                                      and abs(y_scale(group[0].bottom)) <= RESPONSE_TOLERANCE_AU))
        checks.update(groups=all(groups_ok), data=all(values_ok))
        panels.append({"id": panel, "expected": "scatter" if index == 0 else "bar", "checks": checks})
    return {"passed": all(all(p["checks"].values()) for p in panels), "panels": panels}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("candidate", type=Path, help="SVG generated for the supplied CSV")
    parser.add_argument("--data", type=Path, default=Path(__file__).with_name("data.csv"),
                        help="CSV used to render the candidate (defaults to data.csv)")
    parser.add_argument("--variation", type=Path, help="second SVG rendered by the same script on data-variation.csv")
    args = parser.parse_args()
    try:
        result = evaluate(args.candidate, args.data)
        if args.variation is not None:
            variation = evaluate(args.variation, Path(__file__).with_name("data-variation.csv"))
            panels = []
            for first, second in zip(result["panels"], variation["panels"]):
                checks = {key: valid and second["checks"][key] for key, valid in first["checks"].items()}
                panels.append({**first, "checks": checks})
            result = {"passed": result["passed"] and variation["passed"], "panels": panels,
                      "datasets": {"reference": result, "variation": variation}}
    except (ET.ParseError, csv.Error, ValueError, OSError, OverflowError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    sys.exit(0 if result["passed"] else 1)
