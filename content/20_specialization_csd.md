本讲源自 CMU 计算机科学系 Nathan Beckmann 教授在 CMU 15-418 / 15-618 中的专题讲义（原题 *The Inexorable Rise of Hardware Specialization*），系统剖析了现代处理器从“传统通用单核性能缩放”走向“异构多核与领域专用硬件加速器”的物理根源与体系结构演进脉络。课程从 Apple A12、Apple M1 与 Intel Alder Lake 的芯片版图切入，沿着摩尔定律、Pollack 经验法则、登纳德缩放终结、暗硅危机与 Hill-Marty 多核阿姆达尔模型展开定量推导，进而结合 Mark Horowitz、Bill Dally、Eyeriss 与 Plasticine 等经典研究，阐明专用加速器的微架构核心原则以及可编程性与硬件能效之间的开放难题。下文严格按照原讲义幻灯片（共 53 页）逐页呈现原始图示与完整中文译注。

---

## 1. 课程导言与当今芯片世界（Slides 01–06）

### Slide 01 · 硬件专用化的不可阻挡之势

![Slide 01：硬件专用化的不可阻挡之势](/assets/slides/20_specialization_csd/slide-01.jpg)

**硬件专用化的不可阻挡之势**（The inexorable rise of hardware specialization）

- **主讲人**：Nathan Beckmann，卡内基梅隆大学（CMU）
- **讲义来源**：~~计算机科学系教师会议，2021 年秋季（CSD faculty meeting, Fall '21）~~（原页以删除线划去）
- **课程编号与学期**：CMU 15-418 / 15-618，2025 年秋季学期（Fall '25；在 2026 年秋季课程中沿用本讲义）

---

### Slide 02 · 当今世界：Apple A12（2019）

![Slide 02：当今世界 Apple A12 芯片版图与专用模块增长趋势](/assets/slides/20_specialization_csd/slide-02.jpg)

**当今世界**（The world today）：**Apple A12（2019）**

- 单颗处理器芯片上集成了 **42 个不同的“IP 模块”**（IP blocks）
- **高性能 CPU 核心**（High-performance CPUs）
- **高能效 CPU 核心**（Energy-efficient CPUs）
- **GPU**（图形处理器）
- **“神经引擎”**（Neural engine）
- **外加 38 个其他专用硬件部件**（+ 38 other specialized widgets）

**传统 CPU 如今只占整颗芯片面积的一小部分！**（Traditional CPUs are a small fraction of the chip!）

- **图示解析**：
  - **背景芯片显微版图**：展示 Apple 移动 SoC 的硅片物理布局（标注有 Emma Wang @Harvard 与 TechInsights 水印），可以看到大核（`Big cores (x2)`）、小核（`little cores (x4)`）、多组 `DDR logic` 接口以及被白线切分出的数十个密密麻麻的专用功能模块。
  - **前景柱状图**：纵轴为**专用 IP 模块数量**（`# of Specialized IP Blocks`），横轴为 Apple A 系列芯片演进（从 2010 年的 A4 到 2017 年的 A11）。专用 IP 模块数量呈现持续陡峭上升趋势：A4（2010）约 9 个、A5 约 12 个、A6 约 17 个、A7 约 22 个、A8 约 29 个、A9 约 31 个、A10 约 36 个、A11（2017）超过 40 个（约 41 个），到 A12 已达 42 个。
- **资料来源**：Emma Wang & Sophia Shao，Harvard VLSI Architecture 研究组芯片显微照片分析项目（`http://vlsiarch.eecs.harvard.edu/research/accelerators/die-photo-analysis/`）。

---

### Slide 03 · 笔记本电脑同样如此：Apple M1 芯片

![Slide 03：笔记本电脑同样如此 Apple M1 芯片版图](/assets/slides/20_specialization_csd/slide-03.jpg)

**笔记本电脑同样如此**（Laptops, too）：**Apple M1 芯片**

- **大核 CPU**（Big CPUs）
- **小核 CPU**（Small CPUs）
- **GPU**（图形处理器）
- **“神经引擎”**（Neural engine）
- **视频编码器**（Video encoder）
- **PCIe 控制器**（PCIe controller）
- **以及其他各类专用模块**（Etc.）

- **图示解析**：右侧为 Hector Martin 标注的 Apple M1 系列芯片显微版图（实拍为 M1 Max 硅片）。红色框线清晰标出了高度异构的片上布局：中上部为高性能核心集群（`PCPU Cluster`，包含多个 `PCPU` 核心）与能效核心集群（`ECPU Cluster`，包含 `ECPU` 核心）；中下部为大面积的 `GPU` 阵列（含多组 `GPU Core`）；右侧可见 `ANE`（Apple Neural Engine 神经引擎）与外接显示引擎（`DISP EXT`）；中部偏左可见 `AVE`（视频编解码引擎）与 `APR`；底部两侧分布着 `AMCC`（内存控制器）与边缘排布的 `DCS`（DRAM 通道物理层）；顶部边缘则密布 `APCIE`（PCIe 控制器）、`ATC`（雷雳/USB4 控制器）、`USB2 PHYs`、`Debug USB2`、`LPDP`（低功耗显示接口）和 `MIPI CSI/DSI`（摄像头与显示接口）。
- **资料来源**：Hector Martin（`https://twitter.com/marcan42/`）。

---

### Slide 04 · Intel 也不例外：Intel Alder Lake

![Slide 04：Intel 也不例外 Intel Alder Lake 芯片版图](/assets/slides/20_specialization_csd/slide-04.jpg)

**Intel 也不例外！**（Also, Intel!）：**Intel Alder Lake**

- **大核 CPU**（Big CPUs）
- **小核 CPU**（Little CPUs）
- **GPU**（集成显卡）
- **以及其他专用模块**（Etc.）

- **图示解析**：右侧为 Nemez 标注的 Intel Alder Lake 桌面/移动处理器彩色版图。即便是一向以同构通用大核见长的 x86 处理器，也已全面迈向异构化：
  - **高性能大核**：8 颗 `Golden Cove Core`（每颗自带 `1.25M L2$`，核心内部标出了前端、调度器、512-bit 向量执行单元、分支预测器等）；
  - **高能效小核**：多组 `Gracemont Core` 组成的 `Gracemont Cluster`（共享 `2M L2$`）；
  - **片上互连与三级缓存**：中央横向贯通一排 `Ring Node`（环形总线节点）与多片 `3M L3$`（三级缓存切片）；
  - **集成图形与媒体专用引擎**：左侧占据大面积硅片，包括 `Media Engine`（媒体编解码引擎）、`Subslice`、`Rasterizer & Geometry`（光栅化与几何管线）、`Unslice`、`2x GTI`、执行单元阵列（`EU`）与纹理/媒体采样器；
  - **外围控制与 I/O**：右侧集成 `4x(?) Display Controller`（显示控制器）、`Memory Controller`（内存控制器）、`System Agent Ring Stop`，边缘布满 `PCIe 5.0/4.0 PHY`、`DMI 4.0 PHY` 以及底部的 `128bit DDR5/DDR4 PHY`。
- **资料来源**：Nemez（`https://twitter.com/GPUsAreMagic`）。

---

### Slide 05 · 硬件究竟发生了什么？

![Slide 05：章节过渡 硬件究竟发生了什么](/assets/slides/20_specialization_csd/slide-05.jpg)

**硬件究竟发生了什么？**（What's going on with hardware?）

本页为引出全讲核心论点的过渡页：为什么从手机芯片（Apple A12）、笔记本芯片（Apple M1）到传统 x86 桌面处理器（Intel Alder Lake），整个半导体产业不约而同地从单一通用处理器走向由数十个异构模块与专用加速器组成的片上系统？

---

### Slide 06 · 本讲核心结论（Takeaways）

![Slide 06：本讲四大核心结论](/assets/slides/20_specialization_csd/slide-06.jpg)

**核心结论**（Takeaways）：

1. **世界正在远离传统的、完全可编程的通用核心**（The world is moving away from traditional, fully programmable cores）。
2. **“非冯·诺依曼”计算似乎是延续性能与能效缩放的必由之路**（"Non-von Neumann" computing seems to be the way to continue scaling）。
3. **关于应当如何为这类新硬件编写程序，目前尚无令人真正信服的完整方案**（There isn't a very compelling story for how one should write programs）。
4. **可编程性与硬件效率之间的最佳平衡点，仍然是一个悬而未决的开放问题**（The best balance between programmability & efficiency is an open question）。

---

## 2. 为何关注硬件与经典工艺性能缩放模型（Slides 07–21）

### Slide 07 · 为何你应该关心硬件？

![Slide 07：章节过渡 为何你应该关心硬件](/assets/slides/20_specialization_csd/slide-07.jpg)

**为什么你应该关心硬件？**（Why should you care about hardware?）

本页为过渡页，面向软件与算法背景的计算机科学研究者和工程师提出设问：硬件架构的底层演变为何直接关乎整个计算领域的发展前景？

---

### Slide 08 · 目标：性能与能效的持续扩展

![Slide 08：目标 性能与能效的持续扩展](/assets/slides/20_specialization_csd/slide-08.jpg)

**目标：性能与能效的持续扩展**（Goal: Performance & efficiency scaling）

- 数十年来，计算机硬件性能一直保持**指数级增长**（Hardware performance has grown exponentially for decades）。
- **基本前提**：这是一件好事，并且我们希望这种增长能够持续下去（Basic assumption: This is good, and we want it to continue）。

---

### Slide 09 · 算法、硬件，还是两者兼具？

![Slide 09：算法 硬件 还是两者兼具 最大流算法性能随时间演进](/assets/slides/20_specialization_csd/slide-09.jpg)

**算法、硬件，还是两者兼具？**（Algorithms, hardware, or both?）

- **算法改进**与**硬件进步**在历史上带来了**相近数量级**的性能提升（Similar order-of-magnitude improvements from algorithm & hardware improvements）。
- **但是，两者如今都面临边际收益递减！**（Diminishing returns from both!）

- **图表解析**：右侧曲线图为**最大流问题性能随时间的演进**（`Max-flow performance over time`），横轴为年份（1975–2015），纵轴为对数坐标下的相对性能（`Relative performance`，从 $1$ 到 $10^9$）：
  - 图中标注了四次里程碑式的**算法轨迹**（`Algorithm trajectory`）垂直阶跃：
    1. 紫色圆点：Edmonds and Karp, 1972（基准起跑线）；
    2. 绿色圆点：Sleator and Tarjan, 1983（性能骤升约两个数量级）；
    3. 蓝色圆点：Ahuja, Orlin, and Tarjan, 1989（再次显著跃升）；
    4. 红色圆点：Goldberg and Rao, 1998（进一步跃升至千万倍量级）。
  - 每条彩色虚线代表固定某一算法、仅依靠历年硬件升级所带来的性能增长；最上方的黑色实线则代表算法突破与硬件进步叠加后的综合前沿性能（2015 年接近 $10^9$ 倍）。
  - 从图中可以看到，单靠硬件（任一虚线）从 1978 年到 2015 年带来了约 $10^5$ 倍的提升，而四代算法革新也贡献了近 $10^4$ 倍的提升；但进入 2000 年之后，黑色综合曲线的斜率明显趋缓，且自 1998 年后未再出现颠覆性的算法阶跃，直观印证了算法与硬件双双面临边际收益递减。
- **资料来源**：Leiserson 等人发表于 *Science* 2020 的著名论文《顶部还有很大空间》（"There's plenty of room at the top", Leiserson+, Science '20）。

---

### Slide 10 · 那么，硬件究竟发生了什么？

![Slide 10：章节过渡 那么硬件究竟发生了什么](/assets/slides/20_specialization_csd/slide-10.jpg)

**好吧，那么硬件究竟发生了什么？**（OK, so what's going on with hardware?）

本页为过渡页，接下来将从半导体工艺缩放的第一性原理出发，通过简洁的数学模型一步步揭示硬件演进的底层规律与危机。

---

### Slide 11 · 摩尔定律：每 18 个月晶体管数量翻倍

![Slide 11：摩尔定律 每18个月晶体管数量翻倍](/assets/slides/20_specialization_csd/slide-11.jpg)

**摩尔定律：每 18 个月晶体管数量翻倍**（Moore's Law: 2x transistors every 18 months）

- **图表解析**：纵轴为对数刻度（从 $10^1$ 到 $10^{11}$ 以上），横轴为年份（1960–2020）。蓝色直线（图例：`# Transistors`）展示了晶体管数量随年份呈完美的指数级增长——在 60 年间增长了约 12 个数量级（$10^{12}\times$）。

---

### Slide 12 · 更小的晶体管速度也更快！

![Slide 12：更小的晶体管速度也更快 频率增长趋势](/assets/slides/20_specialization_csd/slide-12.jpg)

**更小的晶体管速度也更快！**（Smaller transistors are faster, too!）

- **图表解析**：在 Slide 11 的晶体管数量曲线（蓝色，`# Transistors`）基础上，新增了橙色直线（图例：`Frequency`，工作频率）。由于晶体管尺寸微缩会缩短电子沟道长度，单个晶体管的开关频率也随年份呈指数上升（每代工艺提升 $\sqrt{2}$ 倍，因此在对数坐标下斜率恰好是晶体管数量斜率的一半，60 年间增长约 $10^6\times$）。

---

### Slide 13 · 乐观性能模型

![Slide 13：乐观性能模型示意图](/assets/slides/20_specialization_csd/slide-13.jpg)

**乐观性能模型**（Optimistic performance model）

- **图示解析**：左侧为一个代表“某项有用计算”（`Some useful computation`）的灰色方块；经过中间标注 `...3 years...` 的箭头（跨越两代摩尔定律工艺周期，晶体管总数增至 $4\times$）后，右侧整齐排列着 $2 \times 2$ 共 **4 个**相同的“某项有用计算”方块。
- 该模型假设工艺微缩带来的所有新增晶体管都能 100% 线性转化为并行执行的有用计算单元，毫无浪费。

---

### Slide 14 · 乐观模型下的性能缩放推导

![Slide 14：乐观模型下的性能缩放推导](/assets/slides/20_specialization_csd/slide-14.jpg)

**性能如何随工艺缩放？**（How does performance scale?）

$$\text{Optimistic performance} = \text{晶体管数量} \times \text{工作频率} = N \cdot f$$

每推进一代工艺（18 个月）：

$$N' = 2N, \qquad f' = \sqrt{2}\, f$$

$$\implies \text{乐观缩放系数（Optimistic scaling factor）} = \frac{N' f'}{N f} = 2\sqrt{2}\times \text{ / 工艺代（约 } 2.83\times \text{）}$$

---

### Slide 15 · 悲观性能模型

![Slide 15：悲观性能模型示意图](/assets/slides/20_specialization_csd/slide-15.jpg)

**悲观性能模型**（Pessimistic performance model）

- **图示解析**：与 Slide 13 形成鲜明对比——左侧为 1 个“某项有用计算”（`Some useful computation`）方块；经过 `...3 years...` 后，右侧芯片面积虽然可容纳 4 倍晶体管（同样划分为 4 格），但只有左上角 1 格在做“某项有用计算”，其余 3 格均标着 `???`，表示架构师不知道如何有效利用这些多出来的晶体管。

---

### Slide 16 · 悲观模型下的性能缩放推导

![Slide 16：悲观模型下的性能缩放推导](/assets/slides/20_specialization_csd/slide-16.jpg)

**性能如何随工艺缩放？**（How does performance scale?）

如果新增的晶体管完全无法发挥作用，那么性能只能单纯依靠更小晶体管带来的主频提升：

$$\text{Pessimistic performance} = \text{工作频率} = f$$

$$f' = \sqrt{2}\, f$$

$$\implies \text{悲观缩放系数（Pessimistic scaling factor）} = \frac{f'}{f} = \sqrt{2}\times \text{ / 工艺代（约 } 1.41\times \text{）}$$

---

### Slide 17 · 巨大的性能鸿沟与计算机体系结构的使命

![Slide 17：乐观与悲观性能模型之间的巨大鸿沟与计算机体系结构的作用](/assets/slides/20_specialization_csd/slide-17.jpg)

**巨大的性能鸿沟！必须把多余的晶体管善加利用！**（Huge performance gap! *Need to put extra transistors to good use!*）

- **图表解析**：横轴为年份（1960–2020），纵轴为对数尺度（从 $10^2$ 到 $10^{17}$ 以上），包含三条曲线：
  - 绿色实线：**乐观性能**（`Optimistic`，$N \cdot f$，60 年间攀升至约 $10^{18}$）；
  - 蓝色虚线：**晶体管数量**（`# Transistors`，$N$，攀升至约 $10^{12}$）；
  - 橙色实线：**悲观性能**（`Pessimistic`，$f$，仅攀升至约 $10^6$）。
- 图表右侧用一条醒目的暗红色大括号跨过绿色乐观线与橙色悲观线之间高达 **12 个数量级**的巨大鸿沟，并标注：**计算机体系结构**（**Computer architecture**）。这精准概括了体系结构学科的核心使命——设计微架构与系统机制，将工艺赋予的晶体管红利转化为真实的性能增长。

---

### Slide 18 · 更贴近历史的性能模型（图示）

![Slide 18：更贴近历史的性能模型 更大的CPU并非4倍快](/assets/slides/20_specialization_csd/slide-18.jpg)

**更贴近历史的性能模型**（Better historical performance model）

- **图示解析**：左侧为一个较小的灰色方块，标注 `Smaller CPU`（较小的 CPU）；经过 `...3 years...`（晶体管数量翻 4 倍）后，右侧变成一个面积为原来 4 倍的巨型单核方块，标注：`Bigger CPU – not 4x faster!!!`（**更大的 CPU——但并非快 4 倍！！！**）。
- 在单核处理器时代，架构师把新增晶体管投入更深的流水线、超标量宽发射、乱序执行引擎、更大分支预测器与片上缓存中，构建更复杂的单核 CPU；然而这种单核膨胀带来的是显著的亚线性回报。

---

### Slide 19 · 更贴近历史的性能模型（Pollack 法则推导）

![Slide 19：更贴近历史的性能模型 平方根缩放推导](/assets/slides/20_specialization_csd/slide-19.jpg)

**更贴近历史的性能模型**（Better historical performance model）

在计算机体系结构中，单核微处理器性能随晶体管资源增长的经典经验模型（即 Pollack 法则）可近似表示为：

$$\text{Realistic performance} \approx \sqrt{N} \cdot f \quad \text{（略偏乐观，slightly optimistic）}$$

代入一代工艺演进（$N' = 2N$，$f' = \sqrt{2}\, f$）：

$$\frac{\sqrt{N'}\, f'}{\sqrt{N}\, f} = \sqrt{2} \cdot \sqrt{2} = 2\times \text{ / 工艺代}$$

$$\implies \text{缩放系数（Scaling factor）} = 2\times \text{ / 工艺代}$$

---

### Slide 20 · 通用 CPU 弥合了约一半的鸿沟且易于编程

![Slide 20：通用 CPU 模型曲线位于乐观与悲观正中](/assets/slides/20_specialization_csd/slide-20.jpg)

**CPU 弥合了约一半的性能鸿沟，并且易于编程**（CPUs close ~half the gap & are easy to program）

- **图表解析**：在 Slide 17 的对数坐标图上，新增一条红色实线（图例：`CPU model`，即 $\sqrt{N} \cdot f$）。
- 由于每代增长系数恰好为 $2\times$（与 `# Transistors` 曲线完全重合），红色 `CPU model` 曲线正好落在绿色 `Optimistic`（$2\sqrt{2}\times$/代）与橙色 `Pessimistic`（$\sqrt{2}\times$/代）两条对数直线的正中央！这意味着在黄金单核时代，通用 CPU 以极佳的顺序编程易用性，为软件世界兑现了约一半的理论工艺红利。

---

### Slide 21 · 简化模型与真实历史趋势高度吻合（局部遮盖版）

![Slide 21：48年微处理器趋势数据 2004年后被遮盖](/assets/slides/20_specialization_csd/slide-21.jpg)

**这些简化模型与现实相去不远！**（Cartoons aren't far from reality!）

- **图表解析**：展示了著名的《48 年微处理器演进趋势数据》（*48 Years of Microprocessor Trend Data*，原始数据截至 2010 年由 M. Horowitz、F. Labonte、O. Shacham、K. Olukotun、L. Hammond 和 C. Batten 收集绘制，2010–2019 年数据由 K. Rupp 续绘），横轴为年份（1970–2020），纵轴为对数刻度（$10^0$ 至 $10^7$ 以上），包含五组实测数据点：
  - 橙色上三角：**晶体管数量**（`Transistors (thousands)`，单位：千）；
  - 蓝色圆点：**单线程性能**（`Single-Thread Performance (SpecINT x 10^3)`）；
  - 绿色方块：**主频**（`Frequency (MHz)`）；
  - 红色下三角：**典型功耗**（`Typical Power (Watts)`）；
  - 黑色菱形：**逻辑核心数**（`Number of Logical Cores`，在 2004 年前始终为 1）。
- **悬念设计**：讲义故意用一个标有 **`REDACTED`**（已涂黑/保密遮盖）的灰色矩形遮住了约 2004 年之后的全部数据！仅看 1970–2004 年的左侧半段，真实世界中的晶体管数量、单线程性能与主频确实各自沿着笔直的对数斜线飙升，与前面推导的“卡通简化模型”惊人地吻合——但 2004 年之后究竟发生了什么突变？这正是下一节要揭晓的真相。

---

## 3. 功耗墙、登纳德缩放终结与工艺演进回顾（Slides 22–30）

### Slide 22 · 房间里的大象

![Slide 22：房间里的大象 过渡页](/assets/slides/20_specialization_csd/slide-22.jpg)

**房间里的大象**（The elephant in the room）

- **图示解析**：页面中央为醒目标题，左下角配有一张非洲大象的照片。此习语意指一个极其庞大、显而易见却在前文简化性能模型中被刻意忽略的关键因素——**功耗与能量消耗（Power & Energy）**。

---

### Slide 23 · 功耗与能耗问题（总功耗公式）

![Slide 23：功耗与能耗问题 总功耗公式](/assets/slides/20_specialization_csd/slide-23.jpg)

**功耗与能耗呢？**（What about power & energy?）

$$\text{Power} = \text{晶体管数量（Number of transistors）} \times \text{单个晶体管功耗（Transistor power）}$$

---

### Slide 24 · 单晶体管动态功耗与几何尺寸依赖

![Slide 24：单晶体管动态功耗公式及其与几何尺寸的关系](/assets/slides/20_specialization_csd/slide-24.jpg)

**功耗与能耗呢？**（What about power & energy?）

$$\text{Power} = \text{Number of transistors} \times \text{Transistor power}$$

$$\text{Transistor power} = C V^2 f$$

- **图示箭头标注**（将公式中的三个物理量分别关联到晶体管几何尺寸）：
  - **电容** $C$（`Capacitance`）$\approx$ 晶体管宽度（`Transistor width`）；
  - **电压** $V$（`Voltage`）$\approx$ 晶体管长度（`Transistor length`，为维持恒定电场强度，电压随沟道长度等比缩小）；
  - **频率** $f$（`Frequency`）：原幻灯片箭头旁文字印作 `Frequency ≈ Transistor length`（注：此处为原讲义笔误，实际物理规律为频率与沟道长度**成反比**，即 $f \propto 1 / \text{Transistor length}$，沟道越短载流子渡越越快、频率越高；这与下一页 Slide 25 中的 $f' = \sqrt{2}\, f$ 完全一致）。

---

### Slide 25 · 摩尔定律推进一代后的参数缩放规律

![Slide 25：摩尔定律推进一代后各物理参数的几何缩放规律](/assets/slides/20_specialization_csd/slide-25.jpg)

**这些参数如何随工艺缩放？**（How do these parameters scale?）

经过一代摩尔定律演进后（After one step of Moore's Law...）：

- **面积缩放**（`Area × 1/2`）：单个晶体管面积减半，因此单位面积晶体管数量翻倍：
  $$N' = 2N$$
- **线性尺寸缩放**（`Linear dimension × 1/√2`，原图右侧蓝色大括号括起以下三式）：
  $$C' = \frac{C}{\sqrt{2}}$$
  $$V' = \frac{V}{\sqrt{2}}$$
  $$f' = \sqrt{2}\, f$$

**以上所有缩放规律，全部纯粹源自晶体管几何尺寸的等比微缩！**（(All of the above just from the geometry of a smaller transistor!)）

---

### Slide 26 · 登纳德缩放：功耗保持恒定！

![Slide 26：登纳德缩放定律推导 功耗保持恒定](/assets/slides/20_specialization_csd/slide-26.jpg)

**登纳德缩放：功耗保持恒定！**（Dennard scaling: Power is constant!）

将上一页的几何缩放关系代入芯片总动态功耗公式：

$$\begin{aligned}
\text{Power}' &= N' C' (V')^2 f' \\
&= 2N \cdot \left(\frac{C}{\sqrt{2}}\right) \cdot \left(\frac{V}{\sqrt{2}}\right)^2 \cdot \left(\sqrt{2}\, f\right) \\
&= N C V^2 f \\
&= \text{Power}
\end{aligned}$$

**功耗保持恒定！**（Power is constant!）

（即便芯片上每秒的晶体管翻转总数暴增了 $2\sqrt{2}\times$！——原注：*(Even with 2√2⨉ more transistor toggling)*）

---

### Slide 27 · 登纳德缩放约在 2003 年终结

![Slide 27：登纳德缩放约在2003年终结](/assets/slides/20_specialization_csd/slide-27.jpg)

**登纳德缩放大约在 2003 年终结。**（Dennard scaling ended in ~2003.）

（供电电压只能降到某个下限，受制于半导体材料的**带隙**等底层物理极限——原注：*(Voltage can only drop up to a point. Band gap, and all that.)* 当电压继续逼近阈值下限时，亚阈值漏电流将呈指数飙升，导致静态功耗失控。）

---

### Slide 28 · 登纳德缩放终结对性能缩放的影响

![Slide 28：登纳德缩放终结导致功耗翻倍与性能增速腰斩](/assets/slides/20_specialization_csd/slide-28.jpg)

**这对性能缩放意味着什么？**（What does this mean for performance scaling?）

没有登纳德缩放之后（电压停滞，$V' = V$）……**糟糕！**（`uh-oh!` ☹️）

$$\text{Power}' = N' C' (V')^2 f' = 2N \left(\frac{C}{\sqrt{2}}\right) V^2 \left(\sqrt{2}\, f\right) = \mathbf{2\times}\ \text{Power}$$

但芯片总功耗**必须**保持近似恒定！（散热器的散热能力存在物理极限——`But power must remain ~constant! (heat sinks have limits)`）

$$\frac{\text{Power}'}{\text{Power}} = 1 \implies \frac{N' \cdot (C/\sqrt{2}) \cdot V^2 \cdot f'}{N \cdot C \cdot V^2 \cdot f} = 1 \implies N' f' = \sqrt{2}\, N f$$

**性能缩放速率急剧下滑**（相比原本 $2\sqrt{2}\times$ 的乐观缩放系数，直接损失了整整 $2\times$！——`Steep decrease in performance scaling (lose 2× off optimistic)`）

---

### Slide 29 · 48 年微处理器演进趋势数据（完整揭示）

![Slide 29：48年微处理器演进趋势数据完整版](/assets/slides/20_specialization_csd/slide-29.jpg)

**《48 年微处理器演进趋势数据》完整揭示**（*48 Years of Microprocessor Trend Data*，揭开 Slide 21 的 `REDACTED` 遮罩）

- **图表解析**：揭开 2004 年之后的“保密遮盖”，物理定律的剧变一览无余：
  - **晶体管数量**（橙色上三角，`Transistors (thousands)`）：继续沿摩尔定律稳步攀升，至 2020 年逼近数百亿颗级别；
  - **典型功耗**（红色下三角，`Typical Power (Watts)`）：在 2004 年触及约 100 W 的散热天花板后被迫横盘，此后长期维持在 100–200 W 区间；
  - **主频**（绿色方块，`Frequency (MHz)`）：在 2004 年触及约 3–4 GHz 后彻底停滞，不再随工艺微缩增长；
  - **单线程性能**（蓝色圆点，`Single-Thread Performance (SpecINT x 10^3)`）：失去主频红利后，增长斜率明显放缓，进入艰难的亚指数爬坡期；
  - **逻辑核心数**（黑色菱形，`Number of Logical Cores`）：自 2005 年起被迫从长期的 1 核突然抬头向上攀升，正式宣告**多核时代**的到来！
- **数据来源标注**：截至 2010 年的原始数据由 M. Horowitz、F. Labonte、O. Shacham、K. Olukotun、L. Hammond 与 C. Batten 收集绘制；2010–2019 年的新图表与数据由 K. Rupp 收集续绘。

---

### Slide 30 · 工艺缩放回顾：摩尔定律未死，但成本与功耗缩放已止步

![Slide 30：工艺缩放回顾与每亿门制造成本趋势](/assets/slides/20_specialization_csd/slide-30.jpg)

**工艺缩放回顾**（Technology scaling recap）

- **摩尔定律尚未消亡**（Moore's Law isn't dead）
  - 至少在台湾和韩国（指台积电 TSMC 与三星的尖端代工产线）尚未终结（At least not in Taiwan & Korea）
- **但是！**（But!）
  - **成本缩放已经停止**（Cost scaling has stopped）
  - **登纳德（功耗）缩放已经停止**（Dennard (power) scaling has stopped）

- **右侧图表解析**：《逻辑门成本趋势》（`Gate Cost Trend`，纵轴为每 1 亿个逻辑门的成本 `Cost per 100M Gates`，横轴为工艺制程节点，来源：`International Business Strategies, Inc.`）：

| 工艺节点 | 90nm | 65nm | 45/40nm | 28nm | 20nm | 16/14nm | 10nm | 7nm |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **每亿逻辑门成本** | 4.01 美元 | 2.82 美元 | 1.94 美元 | **1.30 美元** | 1.42 美元 | 1.43 美元 | 1.45 美元 | 1.52 美元 |

  可见在 28nm 之前，每一代新工艺都会显著拉低单位逻辑门成本；但自 28nm 之后，先进光刻与多重曝光等工艺复杂度激增，每亿门成本触底反弹并缓慢上升，标志着“工艺微缩顺带降价”的经济红利也已终结。

---

## 4. 从同构众核到异构多核：多核时代的阿姆达尔定律（Slides 31–36）

### Slide 31 · 回到绘图板：同构“众核”设计

![Slide 31：回到绘图板 同构众核设计示意图](/assets/slides/20_specialization_csd/slide-31.jpg)

**回到绘图板……**（Back to the drawing board...）

- **“众核”设计**（"Manycore" designs）
  - 代表项目：**TRIPS、RAW、Tilera**
- **图示解析**：左侧是一个庞大的单核 `Bigger CPU`，经过白色右箭头后，右侧将其拆分为一个 $3 \times 3$ 共 **9 颗**精简的 `Smaller CPU` 网格阵列。既然单核堆砌晶体管只能换来 $\sqrt{N}$ 的性能回报且功耗吃紧，体系结构界首先尝试将同样面积切分为大量小而精的核心。

---

### Slide 32 · “多核时代的阿姆达尔定律”：基础模型

![Slide 32：Mark Hill 多核时代的阿姆达尔定律基础模型](/assets/slides/20_specialization_csd/slide-32.jpg)

**“多核时代的阿姆达尔定律”**（"Amdahl's Law in the Multicore Era"）

- **学者与荣誉**：Mark Hill，威斯康星大学（Wisconsin），2019 年 Eckert-Mauchly 奖得主（原页拼作 `Eckhert-Mauchly '19`，右上角附 Mark Hill 教授肖像）。
- 将程序建模为**串行区域**（sequential）与**并行区域**（parallel）两部分。
- 沿用相同的单核 CPU 性能模型（$\text{perf} = \sqrt{N}$），但现在将总晶体管资源 $N$ 拆分给不同数量的核心。
- **阿姆达尔定律**（Amdahl's Law）：

$$\text{Speedup} = \frac{1}{(1 - s) + \dfrac{s}{P}}$$

  - $s$ = 程序中可以并行执行的部分所占比例（fraction of program that can run in parallel）；
  - $P$ = 处理器核心数量（number of processors）；
  - （假设并行区域能获得理想的线性加速——assumes ideal speedup in parallel region）。

---

### Slide 33 · 同构众核设计的加速比分析

![Slide 33：同构众核设计的阿姆达尔定律加速比曲线](/assets/slides/20_specialization_csd/slide-33.jpg)

**“多核时代的阿姆达尔定律”**（"Amdahl's Law in the Multicore Era"）——**同构众核设计的加速比**（Speedup from a manycore design）

- **模型参数与公式**（左侧）：
  - $x = \text{CoreSize}$（单颗核心面积，以最小基础核心面积为 1 个单位）；
  - $P = n / x$（总芯片面积为 $n$ 时可容纳的核心总数）；
  - 串行段由单核以 $\sqrt{x}$ 速度执行，并行段由 $P$ 核以 $P\sqrt{x}$ 总吞吐执行，整理得整体加速比：

$$\text{Speedup} = \frac{1}{\dfrac{1 - s}{\sqrt{x}} + \dfrac{s}{P\sqrt{x}}} = \frac{\sqrt{x}}{(1 - s) + \dfrac{s}{P}}$$

- **曲线图解析**（中央，`Symmetric, n = 256`）：
  - 横轴为**核心尺寸**（`Core size`，从 0 到 256 的对数分布刻度），纵轴为**同构加速比**（$\text{Speedup}_{\text{symmetric}}$，0 到 250）；
  - 五条曲线对应不同的程序并行比例 $f$（图中以 $f$ 表示并行比例，即左侧公式中的 $s$）：
    - 红色实线 $f = 0.999$：在核心尺寸最小时（256 颗小核）加速比高达约 204，随后随核心变大而单调下降；
    - 橙色点线 $f = 0.99$：峰值跌落至约 80（出现在核心尺寸约 2–4 处）；
    - 绿色点划线 $f = 0.975$：峰值约 50（核心尺寸约 6–8）；
    - 紫色虚线 $f = 0.9$：峰值仅约 28（核心尺寸约 16–32）；
    - 蓝色实线 $f = 0.5$：核心越大反而越快，在单颗大核（核心尺寸 256）处达到最高加速比约 16。
- **右侧核心洞察**：
  - **除非程序的并行度达到 $\ge 99.9\%$，否则加速比低得令人震惊！**（Speedup is surprisingly awful unless program is $\ge 99.9\%$ parallel!）
  - **不存在一个放之四海而皆准的单一最优核心尺寸！**（No good single choice for core size!）

---

### Slide 34 · 再次回到绘图板：异构多核设计

![Slide 34：再次回到绘图板 异构多核大小核设计](/assets/slides/20_specialization_csd/slide-34.jpg)

**再次回到绘图板……**（Back to the drawing board again...）

- 问题根源在于**串行瓶颈**（Problem is *sequential bottleneck*）
- $\implies$ **异构多核设计**（Heterogeneous multicore design）
- **大核 CPU 在局部上是低效的，但在全局上是高效的**（Big CPUs are locally inefficient, but globally efficient）——尽管单颗大核每单位面积/功耗的算力回报低，但它能大幅缩短整个程序的串行执行时间，从而解放系统整体性能。
- **图示解析**：右侧为 $3 \times 3$ 等效芯片面积的异构布局：左上角 $2 \times 2$ 区域合并为 1 颗 `Bigger CPU`，专门处理串行代码；右侧与下方剩余的 5 个格子部署 5 颗 `Smaller CPU`，用于并行加速。

---

### Slide 35 · 异构/非对称多核设计的加速比分析

![Slide 35：异构非对称多核设计的阿姆达尔定律加速比曲线](/assets/slides/20_specialization_csd/slide-35.jpg)

**“多核时代的阿姆达尔定律”**（"Amdahl's Law in the Multicore Era"）——**异构/非对称设计的加速比**（Speedup from a heterogeneous/asymmetric design）

- **模型参数与公式**（左侧）：
  - $x = \text{BigCore}$（大核占用面积，小核尺寸为 1）；
  - $P_{\text{Small}} = (n - x) + 1$（注：此处按原讲义所写公式忠实呈现；Hill & Marty 原论文中严格为 $n - x$ 颗小核，总并行吞吐 $T = (n - x) + \sqrt{x}$，在 $n = 256$ 时差异极微）；
  - $T = P_{\text{Small}} + \sqrt{x}$（并行阶段大核与所有小核共同工作时的总吞吐）；
  - 串行阶段交由大核执行（速度 $\sqrt{x}$），并行阶段全核协同（吞吐 $T$），整体加速比为：

$$\text{Speedup} = \frac{1}{\dfrac{1 - s}{\sqrt{x}} + \dfrac{s}{T}}$$

- **曲线图解析**（中央，`Asymmetric, n = 256`，横轴为**大核尺寸（小核尺寸 = 1）** `Big core size (small core size = 1)`，纵轴为加速比，注：原图纵轴标签沿用论文误印 `Speedup_symmetric`，实为非对称加速比）：
  - 红色实线 $f = 0.999$：峰值突破 230（大核尺寸约 12–16）；
  - 橙色点线 $f = 0.99$：峰值飙升至约 166（大核尺寸约 36–48），远超同构众核的 80；
  - 绿色点划线 $f = 0.975$：峰值跃升至约 125（大核尺寸约 64），是同构众核的 2.5 倍；
  - 紫色虚线 $f = 0.9$：峰值提升至约 65（大核尺寸约 100–128）；
  - 蓝色实线 $f = 0.5$：峰值亦提升至约 24（大核尺寸约 192）。
- **右侧核心洞察**：
  - **加速比大幅改善，且对核心尺寸的选择不再那么敏感！**（Speedup is much better & less sensitive to core size! 曲线顶部形成宽阔的平缓高台）
  - **（但上限依然受限于程序的并行比例）**（(But still limited by parallel fraction)）

---

### Slide 36 · 工程实践中的异构与众核架构

![Slide 36：工程实践中的异构与众核架构 Nvidia GP104 版图](/assets/slides/20_specialization_csd/slide-36.jpg)

**实践中的异构与众核**（Heterogeneity & manycore in practice）

- **在移动设备中十分常见**（例如 ARM 的 `big.LITTLE` 大小核架构）。
- **在服务器系统中同样十分常见**：
  - **Intel Xeon** 扮演“大 CPU”的角色（Intel Xeon is the "big CPU"）；
  - **Nvidia GPU** 扮演“众核”的角色——虽然其微架构长得略有不同，但底层原理完全一致（Nvidia GPU is the "manycore" — design looks a little different, but the principle is the same）；
  - **重要辨析**：在这一演进脉络中，GPU **并非**狭义上的固定功能“加速器”，而是一种**可编程众核处理器**（更准确地说，它处于通用众核与专用加速器之间的中间地带——Important: GPU is *not* an "accelerator" in this story; it is a programmable manycore (really, its somewhere in between)）。
- **图示解析**：右侧展示了 **Nvidia GP104**（Pascal 架构代表芯片，如 GTX 1080 核心）的彩色硅片显微照片，可以看到高度规则、大规模重复排列的流式多处理器（SM）集群网格，直观呈现了“可编程众核”的空间结构特征。

---

## 5. 暗硅危机与硬件专用化的崛起（Slides 37–41）

### Slide 37 · 为什么走向硬件专用化？

![Slide 37：章节过渡 为什么走向硬件专用化](/assets/slides/20_specialization_csd/slide-37.jpg)

**为什么走向专用化？**（Why specialization?）

本页为过渡页：既然异构多核（大小核 CPU 或 CPU + GPU）已经缓解了串行瓶颈，为什么芯片上还必须塞入几十个领域专用硬件模块？答案在于登纳德缩放终结后无法绕开的物理现实。

---

### Slide 38 · “暗硅”（Dark Silicon）的定量必然性

![Slide 38：暗硅危机 每代30%新增晶体管无法同时开启](/assets/slides/20_specialization_csd/slide-38.jpg)

**“暗硅”**（"Dark silicon"）

$$N' = 2N$$

**但是**（*but*），在恒定功耗预算约束下（见 Slide 28）：

$$N' f' = \sqrt{2}\, N f$$

若保持频率不降，能同时活跃工作的晶体管占比上限为 $\dfrac{\sqrt{2}}{2} \approx 70.7\%$，闲置比例约为 $1 - \dfrac{1}{\sqrt{2}} \approx 29.3\% \approx 30\%$：

$$\implies \text{每一代工艺演进，我们都无法同时使用 } 30\% \text{ 的新增晶体管！}$$

（或者我们必须让芯片上的一切整体降频 $30\%$ 运行……——原注：*(Or we must run everything 30% slower...)*）

---

### Slide 39 · 暗硅催生专用硬件

![Slide 39：暗硅催生专用硬件及经典文献](/assets/slides/20_specialization_csd/slide-39.jpg)

**暗硅 $\implies$ 专用硬件**（Dark silicon $\implies$ Specialized hardware）

- **高效利用晶体管的压力日益加剧**（Mounting pressure to use transistors efficiently）。
- **传统通用架构设计不可避免地会留下大量闲置晶体管**（Conventional designs will have idle transistors）。
- **既然如此，何不为那些重要的计算任务添加定制专用硬件呢？**（*Why not add custom hardware for important computations?*）——平时断电处于“暗”态，仅在执行对应任务时激活，从而在相同功耗墙内换取数量级的有效性能提升。

- **底部经典参考文献**：
  - Esmaeilzadeh 等人，ISCA 2011：《暗硅与多核缩放的终结》（"Dark silicon and the end of multicore scaling", Esmaeilzadeh+ ISCA'11）；
  - Venkatesh 等人，ASPLOS 2010：《节能核：降低成熟计算的能耗》（"Conservation cores: Reducing the energy of mature computations", Venkatesh+ ASPLOS'10）。

---

### Slide 40 · 通用 CPU 极度低效：100 倍能效提升空间

![Slide 40：Mark Horowitz 通用CPU单条指令能耗拆解图](/assets/slides/20_specialization_csd/slide-40.jpg)

**通用 CPU 非常低效**（CPUs are very inefficient）

- **学者与来源**：Mark Horowitz，斯坦福大学（Stanford），ISSCC 2014 主题演讲（ISSCC'14 keynote，右上角附 Mark Horowitz 教授肖像）。
- **CPU 仅将约 $1\%$ 的能量花在真正有用的计算工作上**（CPU spends $\approx 1\%$ energy on useful work）
- $\implies$ **蕴含高达 $100\times$ 的能效优化空间！**（$\implies 100\times$ opportunity!）

- **图表解析**：下方横向堆叠条形图标题为**指令能耗拆解**（`Instruction Energy Breakdown`），执行一条总能耗为 **70 pJ** 的基本加法指令时，能量去向如下：

| 能耗开销项 | 对应能耗 | 说明 |
| :--- | :---: | :--- |
| **指令缓存访问**（`I-Cache Access`） | **25 pJ** | 深蓝条最左段，每周期从指令缓存取指的能耗 |
| **寄存器堆访问**（`Register File Access`） | **6 pJ** | 深蓝条第二段，读写通用寄存器堆的能耗 |
| **控制逻辑**（`Control`） | **约 38 pJ** | 深蓝条最长段，指令译码、调度、时钟分配与流水线控制开销 |
| **加法运算本身**（`Add`） | **约 1 pJ** | 最右侧极窄的红色细条，真正执行有效算术运算的能耗（仅约 $1\%$） |

---

### Slide 41 · 现代片上系统（SoC）的架构示意图

![Slide 41：现代片上系统 SoC 架构示意图](/assets/slides/20_specialization_csd/slide-41.jpg)

**片上系统（SoC）架构示意图**（Cartoon of a system on a chip (SoC)）

- **核心演变**：将异构多核处理器中的**一部分小核 CPU**，替换为**能效高出约 100 倍的专用加速器**（Replaces some small CPUs in heterogeneous multicore with specialized accelerators that are ~100x more energy-efficient）。
- **图示解析**：右侧是一个 $4 \times 4$ 单元规模的片上系统版图：
  - 左上角 $2 \times 2$ 区域为 1 颗 `Bigger CPU`（高性能大核）；
  - 其余左三列分布着 8 颗 `Smaller CPU`（高能效小核）；
  - 最右侧整列原本属于小核的 4 块区域被替换为 4 种不同颜色的专用硬件模块：
    - 粉色块：**DNN 加速器**（`DNN accelerator`）；
    - 蓝色块：**视频编码器**（`Video encoder`）；
    - 绿色块：**图处理器？**（`Graph processor?`）；
    - 橙色块：**`???`**（面向未来新兴重要计算任务的未知专用模块）。

---

## 6. 深入底层：专用加速器的核心设计原则（Slides 42–46）

### Slide 42 · 深入底层：加速器设计基础

![Slide 42：深入底层 加速器设计基础 大规模复制极简定制电路](/assets/slides/20_specialization_csd/slide-42.jpg)

**深入底层：加速器设计基础**（Under the hood: Basics of accelerator design）

- **设计目标**：将所有能量都花在真正有用的计算工作上（Goal: Spend all energy on useful work）。
- **核心手法**：将极简的定制电路大规模复制多份（Replicate minimal, custom circuit many times）：
  - **最大化并行度**（Maximize parallelism）；
  - **消除通用控制开销**（Eliminate overhead）；
  - **重新回到“乐观”缩放区间**（Back to 'optimistic' scaling regime，即令性能重新逼近 $N \cdot f$ 扩展）。
- **图示解析**：左下角标出 `Some useful computation` 指向单个极简定制电路方块 `X`，经过标注 `Accelerate!` 的大箭头后，右侧将其无缝平铺复制成一个 $7 \times 8$ 共 **56 个 `X` 单元**的密集二维阵列。

---

### Slide 43 · 加速器设计：数据搬运成为主导能耗

![Slide 43：Bill Dally 芯片级计算与数据搬运能耗对比图](/assets/slides/20_specialization_csd/slide-43.jpg)

**加速器设计：数据搬运**（Accelerator design: Data movement）

- **学者与来源**：Bill Dally，Nvidia / 斯坦福大学（Stanford），SC 2015 主题演讲（SC'15 keynote，右上角附 Bill Dally 教授肖像）。
- **核心论断**：一旦消除了通用 CPU 的控制低效之后，**数据搬运**便消耗了绝大部分能量（With CPU inefficiency removed, *data movement* consumes most energy）。
- **图示解析**：下方暗红色方形芯片示意图上，用亮蓝色线段与方块直观对比了芯片内外部不同距离的数据搬运能耗与算术计算能耗：

| 操作 / 路径 | 典型能耗 | 物理位置与直观对比 |
| :--- | :---: | :--- |
| **64-bit 双精度浮点运算**（`64-bit DP`） | **20 pJ** | 芯片左上角极小的白色方块 |
| **256-bit 局部短距片上总线**（`256-bit buses`） | **26 pJ** | 顶部极短的一小段蓝色垂线 |
| **256-bit 访问 8 kB 片上 SRAM**（`256-bit access 8 kB SRAM`） | **50 pJ** | 局部蓝底白框小方块 |
| **256-bit 半芯片跨度片上总线** | **256 pJ** | 跨越约半个芯片高度的蓝色竖线 |
| **高效片外互连链路**（`Efficient off-chip link`） | **500 pJ** | 芯片右边缘中部黑色高速接口 |
| **256-bit 跨全芯片长距总线** | **1 nJ**（1,000 pJ） | 沿芯片左、下两条长边呈 L 形跨越整颗芯片的蓝线 |
| **片外 DRAM 读写**（`DRAM Rd/Wr`） | **16 nJ**（16,000 pJ） | 芯片右上角黑色内存接口——单次访存能耗高达 64-bit 浮点运算的 **800 倍**！ |

---

### Slide 44 · 加速器设计即算法设计

![Slide 44：Bill Dally 加速器设计即算法设计名言](/assets/slides/20_specialization_csd/slide-44.jpg)

**加速器设计即算法设计**（Accelerators as algorithm design）

- **学者与来源**：Bill Dally，Nvidia / 斯坦福大学（Stanford），*Communications of the ACM* 2020（CACM'20，右上角附 Bill Dally 教授肖像）。
- **原文引用与完整译文**：
  > “要从专用硬件中获得高加速比与能效收益，通常需要修改底层算法……
  >
  > **当逻辑电路近乎免费时，存储器便占据了主导地位。** 由于绝大多数加速器的芯片面积与功耗都由存储主导，仅凭考察存储器开销，就能对这些硬件成本做出合理的一阶估计……”
  >
  > （原文：*"Achieving high speedups and gains in efficiency from specialized hardware usually requires modifying the underlying algorithm... **When logic is free, memory dominates.** Because the area and power of most accelerators are memory dominated, a reasonable first estimate of these costs can be made by considering only the memory..."*）

---

### Slide 45 · 加速器的数据搬运优化：直连数据流与片上暂存器

![Slide 45：加速器数据搬运优化 单元直连与大容量片上暂存器](/assets/slides/20_specialization_csd/slide-45.jpg)

**加速器设计：数据搬运**（Accelerator design: Data movement）

- **数据值直接从一个运算单元路由到下一个运算单元——不再经过寄存器堆！**（Data values routed directly from one operation to another – no register file!）
- **配置大容量片上存储器，将数据就近存放**（Big on-chip memory to store values nearby）。
- **图示解析**：与 Slide 42 的纯计算阵列相比，右侧硅片面积发生了重大重组：
  - 上半部分划出大块硅片用于部署**暂存器片上存储器**（`"Scratchpad" memory`，由软件/硬件显式管理，避免通用 Cache 的 Tag 查表与一致性开销）；
  - 下半部分保留一个 $4 \times 8$ 的定制计算单元 `X` 阵列；
  - 阵列内部用短距离黑色箭头将各列自上而下直接相连，并在最底行自左向右横向级联，最后从右下角拉出一条回环通路直接写回上方的 Scratchpad 存储器——完整体现了**空间数据流直连 + 就近片上存储**的加速器微架构范式。

---

### Slide 46 · 里程碑案例：Eyeriss 卷积神经网络加速器

![Slide 46：Eyeriss 卷积神经网络加速器与芯片版图](/assets/slides/20_specialization_csd/slide-46.jpg)

**Eyeriss**

- **开创性的卷积神经网络（CNN）专用加速器**（Groundbreaking CNN accelerator）：
  - **大容量片上存储器**（Big on-chip memory）；
  - **面向 CNN 定制的片上互连网络拓扑**（Custom on-chip network topology for CNNs）。
- **作者与发表会议**：Yu-Hsin Chen（MIT）、Tushar Krishna（MIT / Georgia Tech）、Joel Emer（MIT / Nvidia）、Vivienne Sze（MIT），发表于 **ISCA 2016**（ISCA'16）。
- **图示解析**：右侧为 Eyeriss 实测芯片显微照片，用醒目的白色边框清晰划分为左右两大区域：
  - 左侧约占芯片三分之一面积：**片上全局缓冲器**（`On-Chip Buffer`），将权重与特征图牢牢留在片上；
  - 右侧约占芯片三分之二面积：**空间处理单元阵列**（`Spatial PE Array`），呈现整齐的二维网格（$12 \times 14$ 共 168 个处理单元），各单元通过面向卷积复用模式定制的片上互连网络直接传递数据与部分和，完美印证了 Slide 45 提炼的加速器设计范式。

---

## 7. 专用化的挑战、开放问题与可编程空间架构（Slides 47–53）

### Slide 47 · 挑战与开放问题

![Slide 47：章节过渡 挑战与开放问题](/assets/slides/20_specialization_csd/slide-47.jpg)

**挑战与开放问题**（Challenges and open problems）

本页为过渡页：虽然硬件专用化能带来百倍量级的局部能效跃升，但在迈向整个计算生态的道路上，依然横亘着严峻的系统与软件难题。

---

### Slide 48 · 两大核心挑战：阿姆达尔定律与编程难题

![Slide 48：硬件专用化的两大核心挑战 阿姆达尔定律与编程](/assets/slides/20_specialization_csd/slide-48.jpg)

**挑战与开放问题**（Challenges and open problems）

- **阿姆达尔定律**（Amdahl's Law）
  - 要想持续扩展系统性能，程序必须有 **$\ge 99.9\%$** 的执行时间运行在加速器上（**似曾相识的困境……**——deja vu...，与同构众核时代如出一辙）；
  - 究竟有多少种计算任务本身值得大动干戈去做硬件加速？（How many computations are worth accelerating anyway?）
- **编程难题**（Programming）
  - 如何面向加速器编写代码并将其编译映射上去？（How to code & compile to accelerators?）
  - **可编程性还有希望吗？**（Is there any hope for programmability?）

---

### Slide 49 · 加速器时代的阿姆达尔定律

![Slide 49：加速器时代的阿姆达尔定律](/assets/slides/20_specialization_csd/slide-49.jpg)

**加速器时代的阿姆达尔定律**（Amdahl's Law in the Accelerator Era）

面临与多核时代完全相同的全部难题，此外还有更棘手的新问题……（All the same problems as multicore, plus...）

- **我们究竟需要多少个加速器？**（How many accelerators do we need?）
  - **边际收益迅速递减**（Rapidly diminishing returns）；
  - **高昂的前期工程研发成本**（Large up-front engineering costs，包括芯片设计、验证、流片与软件生态维护）。
- **灵魂发问**：**加速器究竟是一种可持续的“性能缩放战略”，还是仅仅是一次性的“红利透支”？**（Are accelerators a scaling strategy or a one-off boost?）

---

### Slide 50 · 可编程性与专用化的权衡

![Slide 50：可编程性与专用化的权衡](/assets/slides/20_specialization_csd/slide-50.jpg)

**可编程性 vs. 专用化**（Programmability vs specialization）

- **如何为一个加速器编写程序？**（How do you write programs for an accelerator?）
  - **操作系统挑战**：OS 如何向软件层通告并暴露当前硬件中有哪些可用的加速器？（OS challenge: How to publish what accelerators are available?）
  - **编程语言 / 编译器挑战**：如何将高层代码自动映射到目标加速器上？（PL/compiler challenge: How to map code onto an accelerator?）
- **当前常见做法：领域特定语言与框架**（Common approach: Domain-specific languages & frameworks，如 PyTorch、Halide、TVM 等）
  - 将程序员限制在框架能够理解的高层抽象算子集合之内（Restrict programmers to high-level operations that the framework understands）；
  - **问题一**：落在算子库之外的代码会迅速演变为阿姆达尔瓶颈（Problem: Non-library code becomes Amdahl bottleneck）；
  - **问题二**：如果某个对新算法至关重要的算子缺失怎么办？（Problem: What if an important operation is missing?）

---

### Slide 51 · 迈向通用加速：可编程非冯·诺依曼架构与 CGRA

![Slide 51：通用加速探索 粗粒度可重构阵列 CGRA 架构示意图](/assets/slides/20_specialization_csd/slide-51.jpg)

**通用加速是否可能？**（General-purpose acceleration?）

- 学术界与工业界对**可编程、非冯·诺依曼架构**的兴趣正在迅速升温（Rising interest in programmable, non-von Neumann architectures）。
- 例如：**粗粒度可重构阵列**（Coarse-grained reconfigurable arrays, **CGRAs**）。
- **架构图解析**：
  - **左侧空间阵列**：最左端黄色竖条代表**存储器**（`Memory`），通过多条双向总线接入中央的**处理单元空间织构**（`Spatial Fabric of Processing Elements`）——一个 $4 \times 4$ 的蓝色处理单元方块网格，网格节点间布满圆形片上路由开关与灰色互连导线（`Fabric Network`）。
  - **右侧单处理单元放大图**（`Processing Element`）：
    - 数据令牌从上方 `Fabric Network` 进入**令牌存储**（`Token store`，包含字段：操作数 1 `op1`、操作数 2 `op2`、谓词 `pred`、线程/迭代标识符 `tid`）；
    - 与之并排的是极小容量的本地**指令存储器**（`Instr memory`，包含字段：操作码 `opcode`、目的路由地址 `dst` 等 `etc.`）；
    - 当所需输入令牌就绪时，令牌存储与指令存储器共同驱动下方的多路 **ALU 阵列**（`ALUs`）完成运算，并将结果令牌直接经由下方 `Fabric Network` 路由至下游处理单元。

---

### Slide 52 · CGRA 的空间数据流映射与历史渊源

![Slide 52：CGRA 的空间静态指令映射原理与历史先驱](/assets/slides/20_specialization_csd/slide-52.jpg)

**CGRA 的核心工作原理与学术渊源**

- **处理器由大规模复制的“PE”（处理单元）构成**（这是获得高效硬件扩展的必要前提——Processor consists of replicated "PEs" (necessary to get efficient scaling)）。
- **编译器将指令静态映射到各个 PE 上，并且指令就常驻在那里！**（Compiler maps instructions to PEs, and they stay there!）
  - **直接编码程序的数据流图**（Directly encodes dataflow graph，数据沿着互连网络在 PE 间流动，彻底省去每周期重复取指与访寄存器堆的开销）；
  - **能够直接从高级语言代码编译，综合问题比 FPGA 简单得多**（Can compile from high-level code; much simpler synthesis problem，因为重构粒度是字级 ALU 与粗粒度存储，而非比特级查找表）。
- **历史先驱**（右侧沿用 Slide 51 的 CGRA 空间织构与 PE 内部微架构图，左侧列出早期探索项目）：
  - **古老的思想**（`Old idea:`）：**TRIPS、Garp、PipeRench**（原页拼作 Piperench）、**DySER**（原页拼作 Dyser）等经典空间计算与可重构架构。

---

### Slide 53 · CGRA 代表案例：Plasticine 与 SambaNova

![Slide 53：CGRA 代表案例 Plasticine 架构与 SambaNova 商业化](/assets/slides/20_specialization_csd/slide-53.jpg)

**CGRA 实例：Plasticine**（Example CGRA: Plasticine）

- **学者与团队**：Kunle Olukotun，斯坦福大学（Stanford，右上角附 Kunle Olukotun 教授肖像）；论文发表于 **Prabhakar 等人，ISCA 2017**（Prabhakar+, ISCA'17）。
- **商业化成果**：成功商业化为 AI 计算芯片公司 **SambaNova**，截至 2021 年 4 月估值高达 **51 亿美元**（Commercialized as SambaNova, at 5.1B 美元 valuation in April'21）。
- **架构图深度解析**：
  - **左上方全局棋盘式阵列**：芯片内部以棋盘格状交替排布**模式计算单元**（`PCU`，Pattern Compute Unit）与**模式存储单元**（`PMU`，Pattern Memory Unit，浅蓝色方块），两者之间通过纵横及对角互连的分布式片上交换开关（`S`）构成高带宽可重构网络；芯片左右两侧边缘部署**地址生成器**（`AG`，浅紫色方块）与**访存合并单元**（`Coalescing Unit`），负责高效聚合片外存储带宽。
  - **右下方单个 PCU 内部微架构放大图**：
    - **输入与分发接口**：左侧接收标量输入（`Scalar Inputs` $\to$ `Scalar FIFO` $\to$ 标量交叉开关 `Scalar Xbar`）、向量输入（`Vector Inputs` $\to$ 多组 `Vector FIFO`）以及控制输入（`Control Inputs`）；
    - **硬件化循环控制**：左下角橙色**控制块**（`Control Block`）配合多级硬件嵌套循环**计数器**（`Counters`：`C0`、`C1`、`C2`、`C3`）自动驱动循环迭代并输出控制信号（`Control Outputs`）；
    - **二维 SIMD 流水线计算核心**：中央主体是由**流水线寄存器**（`PR`）与**功能单元**（`FU`）交替级联组成的 $4$ 通道 $\times$ 多级深度向量流水线阵列，支持跨级旁路与归约，最终在右侧输出标量结果（`Scalar Outputs`）与向量结果（`Vector Outputs`）。这一设计将高级并行编程模式（Map、Reduce、Zip、Stencil 等）直接映射为高效的空间硬件数据流，代表了在可编程性与极致能效之间寻求突破的前沿方向。
