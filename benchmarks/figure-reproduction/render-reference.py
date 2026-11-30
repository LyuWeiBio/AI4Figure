"""Render the benchmark's time series and group means from its CSV."""

import argparse
import csv
import math
from statistics import mean

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("csv_file")
    parser.add_argument("output_svg")
    args = parser.parse_args()

    colors = {"Control": "#4477AA", "Treated": "#CC6677"}
    samples = {group: [] for group in colors}
    with open(args.csv_file, newline="", encoding="utf-8") as source:
        reader = csv.DictReader(source)
        if not {"group", "time_h", "response_au"}.issubset(reader.fieldnames or []):
            parser.error("The CSV must contain group, time_h and response_au.")
        for row in reader:
            group = row["group"]
            point = float(row["time_h"]), float(row["response_au"])
            if group not in samples or not all(math.isfinite(value) for value in point):
                parser.error(f"Invalid group or measurements on CSV line {reader.line_num}.")
            samples[group].append(point)
    if not all(samples.values()):
        parser.error("Both Control and Treated need at least one measurement.")

    plt.rcParams.update({"svg.fonttype": "none", "font.size": 10})
    figure, (left, right) = plt.subplots(1, 2, figsize=(8, 4))
    figure.subplots_adjust(left=0.11, right=0.96, top=0.85, bottom=0.18, wspace=0.48)
    for axis in (left, right):
        axis.spines[["right", "top"]].set_visible(False)
        axis.set_ylim(0, 10)
        axis.set_yticks(range(0, 11, 2))

    # Panel A
    left.set_title("A", loc="left", fontweight="bold")
    left.set_xlabel("Time (h)")
    left.set_ylabel("Response (AU)")
    left.set_xlim(0.5, 3.5)
    left.set_xticks([1, 2, 3])
    for group, color in colors.items():
        times, responses = zip(*samples[group])
        left.scatter(times, responses, color=color, s=45)

    # Panel B
    right.set_title("B", loc="left", fontweight="bold")
    right.set_xlabel("Group")
    right.set_ylabel("Mean response (AU)")
    means = [mean(response for _, response in samples[group]) for group in colors]
    right.bar(list(colors), means, width=0.60, color=list(colors.values()))
    right.set_xlim(-0.60, 1.60)
    figure.savefig(args.output_svg, format="svg")
    plt.close(figure)


if __name__ == "__main__":
    main()
