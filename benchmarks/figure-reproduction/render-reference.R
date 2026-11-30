# Render the benchmark's time series and group means. Requires svglite.
args <- commandArgs(trailingOnly = TRUE)
if (length(args) != 2L) stop("Usage: Rscript render-reference.R data.csv output.svg")
if (!requireNamespace("svglite", quietly = TRUE)) stop("Install the R package svglite to preserve SVG text.")
observations <- read.csv(args[[1]], stringsAsFactors = FALSE)
required <- c("group", "time_h", "response_au")
if (!all(required %in% names(observations))) stop("The CSV must contain group, time_h and response_au.")
colors <- c(Control = "#4477AA", Treated = "#CC6677")
if (!setequal(unique(observations$group), names(colors)) ||
    !all(is.finite(observations$time_h)) || !all(is.finite(observations$response_au))) {
  stop("Both Control and Treated need finite numeric measurements.")
}

svglite::svglite(args[[2]], width = 8, height = 4)
par(mfrow = c(1, 2), mar = c(4.2, 4.2, 2.9, 1.1), mgp = c(2.5, 0.65, 0),
    tcl = -0.25, xaxs = "i", yaxs = "i", bty = "l")

# Panel A
plot(observations$time_h, observations$response_au, col = colors[observations$group],
     pch = 16, cex = 1.3, xlim = c(0.5, 3.5), ylim = c(0, 10), axes = FALSE,
     xlab = "Time (h)", ylab = "Response (AU)")
axis(1, at = 1:3)
axis(2, at = seq(0, 10, 2), las = 1)
box()
title(main = "A", adj = 0, line = 0.5)

# Panel B
means <- vapply(names(colors), function(group) {
  mean(observations$response_au[observations$group == group])
}, numeric(1))
positions <- barplot(means, col = unname(colors), border = NA, ylim = c(0, 10),
                     space = 0.6, axes = FALSE, axisnames = FALSE,
                     xlab = "Group", ylab = "Mean response (AU)")
axis(1, at = positions, labels = names(colors))
axis(2, at = seq(0, 10, 2), las = 1)
box()
title(main = "B", adj = 0, line = 0.5)
invisible(dev.off())
