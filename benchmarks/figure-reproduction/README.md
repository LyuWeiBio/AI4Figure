# 逐面板复现基准

[reference.png](reference.png) 是可上传到工作台的 1600 × 800 参考图，由独立制作的 [reference.svg](reference.svg) 渲染而成。[data.csv](data.csv) 提供这张图的全部数据。该练习使用合成教学数据。

| 面板 | 复现目标 |
|---|---|
| A，左侧 | 散点图，横轴 `Time (h)`，纵轴 `Response (AU)`。Control 和 Treated 各有三个圆点。 |
| B，右侧 | 柱状图，横轴 `Group`，纵轴 `Mean response (AU)`。每根柱从零起，柱高分别为 Control 的 11/3 和 Treated 的 7。 |

两个面板均使用蓝色 `#4477aa` 表示 Control，红色 `#cc6677` 表示 Treated。B 的类别刻度标明颜色对应的组名。统计数据时，两组分别取各自三个时间点的算术平均。

## 在工作台评估一个模型

1. 在工作台上传 [reference.png](reference.png)，把下方图注粘贴到 **Figure legend**，选择要评估的模型，再点击 **生成分析报告**。
2. 进入 **复现步骤**，在 **Python / R 代码框架** 中选择语言并点击 **下载脚本**。将下载的文件作为下方命令的候选脚本。记录模型、提示词版本、语言，以及是否改动过脚本，以便比较不同轮次。
3. 用下方的隔离命令运行候选脚本。运行器先传入 [原始数据](data.csv)，再传入 [变更数据](data-variation.csv)。同一份脚本在两个独立容器中各接收输入 CSV 与输出 SVG 两个位置参数。两轮分别检查散点和柱高是否来自当轮数据。脚本若不能读取数据或导出指定文件，可将此轮记录为运行失败。若手头已有用该 CSV 渲染的候选 SVG，可直接运行检查器。

可复制的 Figure legend

```text
Figure 1. 两组随时间的响应及组内平均响应（合成教学数据）。原始数据表 data.csv 包含 group、time_h、response_au 三列，每行是一次观测。A，时间（小时）与响应（任意单位 AU）的散点图，每组三个观测点。B，分别对 Control 与 Treated 的三个时间点取算术平均，柱从零开始。左侧 A 与右侧 B 共用颜色映射，蓝色 #4477aa 为 Control，红色 #cc6677 为 Treated。坐标名称与图中英文标注一致。
```

## 验收候选图

基准的渲染约定为两个位置参数（输入 CSV、输出 SVG），SVG 保留可选择的文字。Matplotlib 可设置 `svg.fonttype = "none"`，R 可使用 `svglite` 图形设备。

从仓库根目录运行以下命令。检查器只读 SVG 和 CSV，使用 Python 3.8+ 标准库，可离线使用。

```sh
python3 benchmarks/figure-reproduction/check.py path/to/candidate.svg
```

命令向标准输出写入 JSON。每个面板分别返回五个布尔值。

| 字段 | 检查内容 |
|---|---|
| `layout` | 两面板左右排列，面板字母位于正确半幅的上部，画布宽高比介于 1.5 和 2.5 之间 |
| `axes` | 轴文字及单位与参考一致，横轴名在下方，纵轴名在左侧 |
| `marks` | 绘图区内数据标记的类别和数量。额外的灰色点或柱、同时间点连线、柱顶短误差棒、平滑趋势线都会使对应面板失败。跨边界线段按落在该面板内的部分评分 |
| `groups` | 每组的颜色和数量，B 的类别文字与对应柱的位置。十六进制颜色和等价的 RGB 写法按同一组色处理 |
| `data` | 从刻度和刻度线校准数据单位，然后对照 CSV 检查散点值、柱子的零基线和平均值。时间容差为 0.03 h，响应容差为 0.10 AU |

全部通过时退出码为 0，有面板未通过时为 1，文件不可读或格式无法检查时为 2。检查器在标准错误中说明格式错误。

评分器根据几何位置识别坐标轴与网格。与边框重合的线、横贯整个绘图区的水平线、纵贯整个绘图区的竖线，以及图区外的图例都不扣分。垂直接触边框的短线，若伸入图区的长度不超过该方向跨度的 4%，按刻度处理。图区内部的短线使用 SVG 坐标容差（对应画布方向跨度的 0.1%）。

可以先用 `reference.svg` 自检，再检查 [wrong-chart.svg](wrong-chart.svg)。后者把 A 画成了分组柱状图，预期 A 的标记检查失败、B 全部通过。仓库附有独立的 Matplotlib 与 R 基础绘图实现，均读取同一份 CSV。运行以下参考脚本时，Python 环境需要安装 Matplotlib，R 环境需要安装 svglite。

```sh
cd benchmarks/figure-reproduction
python3 render-reference.py data.csv python.svg
python3 check.py python.svg
Rscript --vanilla render-reference.R data.csv r.svg
python3 check.py r.svg
```

要验证脚本确实读取 CSV，可用同一脚本再渲染 `data-variation.csv`。第二组数据改变了时间和响应，调整了行序，Control、Treated 的均值分别为 17/3、3。已有两次输出时可运行下列命令：

```sh
cd benchmarks/figure-reproduction
python3 check.py first.svg --variation second.svg
```

两轮结果分别在 `datasets.reference` 和 `datasets.variation`。顶层保留 `passed` 和 `panels`，各检查项在两轮都通过时为真。单独验收第二张 SVG 可用 `python3 check.py second.svg --data data-variation.csv`。两种调用使用相同的退出码。

## 隔离评估生成的代码

在仓库根目录运行以下命令之一。将镜像名替换为本机已安装并信任的 Linux 容器镜像。候选脚本按顺序接收两个位置参数，分别为 CSV 的路径和待写入的 SVG 路径。

```sh
node benchmarks/figure-reproduction/run-isolated.mjs python my-local-python-image candidate.py
node benchmarks/figure-reproduction/run-isolated.mjs r my-local-r-image candidate.R
```

运行器使用本地 Docker Unix socket。镜像需要提供 `/bin/sh`、coreutils 的 `timeout` 与 `cat`，以及候选脚本使用的语言和绘图库。运行器复用本地镜像，在每轮容器内以相同文件名传入当轮数据，生成 SVG，然后返回两轮的评分 JSON。容器中产生的原始 SVG 不会写回工作目录。

## 适用范围

本基准只评估上述两面板练习。SVG 应使用可见文字、左下方相接的轴线、线性数值刻度、内联颜色和简单矢量图元。评分器按 SVG 的 viewBox、变换、圆点、矩形、常见绘图路径和局部标记引用读取坐标。绘图区内请使用独立的数据图元，图例放在图区外。渐变、图片、文字轮廓、复杂 CSS、裁剪和图层遮挡等完整浏览器渲染效果超出评分范围。统计方法、其他图型和科研结论仍需要独立验收。
