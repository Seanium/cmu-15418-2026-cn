本讲对应 CMU 15-418 / 15-618（Fall 2026）并行计算机体系结构与编程课程的**互连网络**（Interconnection Networks）专题，完整涵盖 `15_interconnects.pdf` 共 47 页原版幻灯片。在前序关于缓存一致性的课程中，多核处理器与主存之间的通信往往被抽象为一条理想化的**共享总线**（Shared Bus）。本讲将打开这一底层黑盒，系统剖析现代多核处理器与**片上网络**（Network-on-Chip, NoC）的三大核心设计维度——**网络拓扑**（Topology）、**路由算法**（Routing）以及**缓冲与流控机制**（Buffering & Flow Control），并深入解读虫洞流控（Wormhole Flow Control）、队头阻塞（Head-of-Line Blocking）与虚拟通道（Virtual Channels）等关键硬件机制。

---

## 1. 课程导入与背景：从共享总线到片上互连网络

### Slide 01 · 课程标题：互连网络

![Slide 01：互连网络课程封面](/assets/slides/15_interconnects/slide-01.jpg)

- **讲次标题**：第 10 讲：互连网络（Lecture 10: Interconnection Networks；注：课程讲义文件编号为 `15_interconnects`，原版幻灯片封面保留讲次号 Lecture 10）
- **课程信息**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming），CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）
- **致谢说明**：部分幻灯片由 Michael Papamichael 制作，其余内容改编自 Onur Mutlu 教授的 CMU 18-742 课程讲义。

---

### Slide 02 · 学习目标

![Slide 02：本讲学习目标](/assets/slides/15_interconnects/slide-02.jpg)

- 完成本讲学习后，你应当能够回答以下三个核心问题：
  - **硬件组件是如何互连的？**（How are hardware components interconnected?）
  - **通信的基本代价是什么？**（What is the basic cost of communication?）
  - **数据是如何在网络中传输并穿越网络的？**（How does data traverse the network?）

---

### Slide 03 · 回顾：前序课程中的基础系统设计

![Slide 03：共享总线系统架构与信号线划分](/assets/slides/15_interconnects/slide-03.jpg)

- **上方系统框图解读**：
  - 展示前序缓存一致性课程中的经典双核共享存储结构：两个**处理器**（Processor）各自连接其私有**缓存**（Cache），两个缓存模块与底部的**主存**（Memory）共同挂载在同一条灰色的**互连共享总线**（Interconnect / shared bus）上。
  - 图中以红框与红色箭头标出：两个缓存与主存均属于**总线客户端**（Bus clients），即**互连节点**（interconnect nodes）。
  - 总线右端连接一个红色的**总线仲裁器**（Bus Arbitrator），负责在多个节点同时请求通信时裁决当前周期的总线使用权。
- **下方总线互连细节**：
  - **总线互连**（Bus interconnect）：所有节点通过一组共享的物理导线相连。
  - 典型的分离事务总线按功能划分为三束信号线：
    - **请求总线**（Request bus）：传输命令与访存地址（`cmd + address`），例如宽 40 bits；
    - **响应总线**（Response bus）：传输返回数据（`data`），例如宽 256 bits；
    - **响应标签**（Response tag）：用于将返回数据与对应的未完成请求匹配，例如宽 3 bits。

---

### Slide 04 · 本讲焦点：现代互连网络设计

![Slide 04：以互连网络取代共享总线的现代多核系统](/assets/slides/15_interconnects/slide-04.jpg)

- **上方架构演进图示**：
  - 与上一页相比，处理器（Processor）、缓存（Cache）和主存（Memory）依然作为**互连节点**（Interconnect nodes，图中以红框和红箭头标出），但中间原本单一的共享总线被替换为一个通用的云状模块——**互连网络**（Interconnection Network）。
- **今日主题**：
  - 探讨如何在并行处理器内部构建高性能互连网络的基本思想。
  - 可以将其直观理解为**片上网络**（a network-on-a-chip, NoC）。

---

### Slide 05 · 互连网络的用途

![Slide 05：互连网络在计算机系统中的连接对象](/assets/slides/15_interconnects/slide-05.jpg)

- **互连网络用于连接系统中的各类硬件部件**：
  - 处理器核与其他处理器核之间（Processor cores with other cores）
  - 处理器与主存之间（Processors and memories）
  - 处理器核与缓存之间（Processor cores and caches）
  - 缓存与缓存之间（Caches and caches）
  - 各类 I/O 设备之间（I/O devices）

---

### Slide 06 · 为何互连网络设计至关重要？

![Slide 06：互连网络对系统可扩展性与性能能效的决定作用](/assets/slides/15_interconnects/slide-06.jpg)

- **系统可扩展性**（System scalability）：
  - 决定能够构建多大节点规模的系统？
  - 向系统中继续增加节点（例如增加更多处理器核心）有多容易？
- **系统性能与能效**（System performance and energy efficiency）：
  - 核心、缓存与主存之间的通信速度有多快？
  - 访问主存的延迟有多长？
  - 整个系统中有多少能量消耗在数据通信而非计算上？

---

### Slide 07 · 持续攀升的核心数量

![Slide 07：Intel Sapphire Rapids Xeon 四芯粒封装解剖标注图](/assets/slides/15_interconnects/slide-07.jpg)

- **图示解读（Intel Sapphire Rapids Xeon 4-Tile MCM 芯片标注图）**：
  - 芯片由 4 块对称的计算芯粒（Tile / Die）组成多芯片模块（Multi-Chip Module, MCM）。以左上角已标注的芯粒为例，内部呈规整的网格状阵列布局：
    - 核心与缓存阵列：包含 15 个 **CPU 瓦片**（CPU Tile，每个集成 1.875 MB 末级缓存 LLC）以及 1 个**内存控制瓦片**（Memory Control Tile），4 块芯粒合计构成 60 核级的大规模片上网格互连系统；
    - 外部存储与 I/O 接口：左侧集成 **128b DDR5 PHY** 与 **GPIO**；顶部集成 **24x UPI**（跨插槽互连）、专用硬件加速器（**DSA / QAT / DLB**）以及两组 **16x PCIe5 或 16x CXL 1.1** 接口；
    - 跨芯粒桥接互连：相邻芯粒边缘密集排布多组紫色 **EMIB PHY**（嵌入式多芯片互连桥物理层，左上芯粒右侧有 3 组、底侧有 2 组），将 4 块硅片高速粘合为一个逻辑统一的共享存储多核处理器。
- **图片来源**：TechPowerUp 芯片标注图（`https://www.techpowerup.com/292204/intel-sapphire-rapids-xeon-4-tile-mcm-annotated`）。

---

## 2. 互连网络基础术语与核心性能属性

### Slide 08 · 章节过渡：互连网络术语

![Slide 08：互连网络术语章节封面](/assets/slides/15_interconnects/slide-08.jpg)

- **本节主题**：互连网络术语（Interconnect terminology）。接下来将界定互连网络的基本硬件构件、核心设计问题以及拓扑与动态性能的量化指标。

---

### Slide 09 · 基本术语

![Slide 09：网络节点、网络接口、交换机与链路定义及示意图](/assets/slides/15_interconnects/slide-09.jpg)

- **网络节点**（Network node）：连接到路由器或交换机的网络端点（network endpoint）。
  - 示例：处理器缓存、内存控制器。
- **网络接口**（Network interface, NI）：
  - 负责将网络节点接入互连网络（完成消息与网络数据包的适配转换）。
- **交换机 / 路由器**（Switch/router）：
  - 将固定数量的输入链路连接到固定数量的输出链路。
- **链路**（Link）：
  - 承载电信号或光信号的一束物理导线（a bundle of wires carrying a signal）。
- **右下角示意图解读**：
  - 左侧 4 个绿色圆圈分别代表网络节点 `0`、`1`、`2`、`3`，每个节点边缘附带一个蓝色小方块代表**网络接口**（Network interface）；
  - 节点 `0` 和 `1` 连接到上方的橙色方块**交换机**（Switch），节点 `2` 和 `3` 连接到下方的橙色方块交换机；
  - 两个交换机之间相连的黑色线段标注为**链路**（Link）。

---

### Slide 10 · 互连网络的三大设计问题

![Slide 10：拓扑、路由与缓冲流控三大设计问题](/assets/slides/15_interconnects/slide-10.jpg)

- **拓扑**（Topology）：交换机之间如何通过链路相互连接。
  - 直接影响路由算法、网络吞吐量、通信延迟以及硬件实现的复杂度与成本。
  - 右上角配图展示了一个 8 节点三级多级互连网络（Omega 网络）作为拓扑结构示意。
- **路由**（Routing）：一条消息如何从源节点（source）穿越网络到达目的节点（destination）。
  - 可以是**静态路由**（static，消息沿预先确定的固定路径传输），也可以是根据实时负载动态选路的**自适应路由**（adaptive based on load）。
- **缓冲与流控**（Buffering and flow control）：
  - 网络中存储何种粒度的数据？是完整的数据包（packets）、部分数据包（partial packets），还是其他单位？
  - 网络如何分配与管理有限的缓冲空间？

---

### Slide 11 · 互连拓扑属性：路由距离、直径与平均距离

![Slide 11：路由距离、网络直径与平均距离定义及 4×4 网格示例](/assets/slides/15_interconnects/slide-11.jpg)

- **路由距离**（Routing distance）：
  - 两个节点之间沿某条路由路径经过的链路数量，通常称为**跳数**（hops）。
- **直径**（Diameter）：
  - 网络中任意两节点之间的**最大路由距离**（the maximum routing distance，通常指最短路径中的最大值）。
- **平均距离**（Average distance）：
  - 所有合法路由路径上的平均路由距离（average routing distance over all valid routes）。
- **右下角图示解读**：
  - 展示一个 $4 \times 4$ 的二维网格（16 个橙色交换机，每个连接 1 个绿色终端节点）。
  - **示例**：从左上角节点到右下角节点至少需要横向跨越 3 条链路、纵向跨越 3 条链路，因此该网格的**直径 = 6**（`diameter = 6`）。

---

### Slide 12 · 互连拓扑属性：直连网络 vs. 间接网络

![Slide 12：直连网络与间接网络结构对比图](/assets/slides/15_interconnects/slide-12.jpg)

- **直连网络 vs. 间接网络**（Direct vs. indirect networks）：
  - **直连网络**（Direct network）：通信端点直接位于网络内部（endpoints sit "inside" the network）。
  - 例如，**网格**（Mesh）就是典型的直连网络：每个节点既是通信端点，又同时充当交换机（every node is both an endpoint and a switch）。
  - 相对地，在**间接网络**（Indirect network）中，终端节点仅挂载在网络外部边界，内部完全由专用交换机构成，数据必须经由若干中间交换级才能从一侧端点送达另一侧端点。
- **下方对比图示解读**：
  - **左图（直连网络）**：$8 \times 8$ 二维网格，共 64 个橙色交换机，每个交换机旁都紧邻并挂载一个绿色端点。
  - **右图（间接网络）**：8 节点三级间接交换网络，8 个绿色端点分布在最左（发送侧）与最右（接收侧），中间为 3 级、每级 4 个橙色交换机。

---

### Slide 13 · 互连拓扑属性：对分带宽与阻塞性

![Slide 13：对分带宽与阻塞/非阻塞网络的定义](/assets/slides/15_interconnects/slide-13.jpg)

- **对分带宽**（Bisection bandwidth）：
  - 衡量递归或规整拓扑全局通信性能的常用指标。
  - 计算方式：将网络节点均分为相等的两半，累加所有被切断链路的带宽总和（严格定义下取所有等分切割中的最小值）。
  - **重要警示**：对分带宽指标可能具有误导性，因为它仅统计物理链路容量，而未计入交换机内部效率与路由算法效率（例如负载不均或仲裁瓶颈）。
- **阻塞 vs. 非阻塞**（Blocking vs. non-blocking）：
  - 如果网络能够同时实现**任意**节点配对之间的无冲突连接，则称为**非阻塞网络**（non-blocking）；否则即为**阻塞网络**（blocking）。

---

### Slide 14 · 示例：阻塞网络与非阻塞网络的判定

![Slide 14：8 节点三级间接网络中的链路冲突与阻塞判定示例](/assets/slides/15_interconnects/slide-14.jpg)

- **问题**：图示网络属于阻塞网络还是非阻塞网络？
  - 首先考虑同时发送 `0→1` 与 `3→7` 两条消息：两条路径互不干扰，可以并行传输。
  - 再考虑同时发送 `1→6` 与 `3→7` 两条消息：**发生阻塞！**（Blocking!!!）
- **图示路径追踪与冲突分析**：
  - 红色高亮路径追踪 `1→6`：从左侧节点 `1` 出发，经第一级第 2 个交换机、第二级最下方（第 4 个）交换机、第三级最下方（第 4 个）交换机，最终抵达右侧节点 `6`。
  - 蓝色高亮路径追踪 `3→7`：从左侧节点 `3` 出发，经第一级最下方（第 4 个）交换机、第二级最下方交换机、第三级最下方交换机，最终抵达右侧节点 `7`。
  - 尽管源端点集合 $\{1, 3\}$ 与目的端点集合 $\{6, 7\}$ 互不重叠，但两条路径在**第二级最下方交换机与第三级最下方交换机之间的同一条物理链路**上被迫重叠，图中黑色箭头明确标注为**冲突**（Conflict）。因此，该网络是**阻塞网络**。
- **左下角图注**：为便于清晰展示，本网络示意图中每个节点被绘制了两次（分别位于最左侧和最右侧）。

---

### Slide 15 · 网络的负载-延迟特性曲线

![Slide 15：互连网络负载-延迟特性曲线与三层设计边界标注](/assets/slides/15_interconnects/slide-15.jpg)

- **基本规律**：网络延迟随着负载（吞吐量）的增加而上升（General rule: latency increases with load (throughput)）。
- **曲线坐标与走势解读**：
  - 横轴为**负载 / 注入流量**（Load - Offered Traffic，单位 `bits/sec`）；纵轴为**通信延迟**（Latency）。
  - 绿色曲线表示网络的实际延迟-负载关系：在轻载区间曲线几乎水平；随着负载上升，排队与竞争加剧，延迟逐步攀升；当负载逼近饱和点时，延迟沿垂直渐近线急剧趋向无穷大。
- **纵轴三条水平参考线（从下至上决定空载延迟）**：
  1. **拓扑决定的最小延迟**（Min latency given by topology）：仅由物理拓扑跳数与线延迟决定的理论下界；
  2. **路由算法决定的最小延迟**（Min latency given by routing algorithm）：计入路由选路开销及可能绕路后的延迟下界；
  3. **零负载延迟 / 空载延迟**（Zero load or idle latency = topology + routing + flow control）：再叠加流控与路由器微架构流水线开销后的实际空载延迟，绿色曲线正由此点出发。
- **横轴三条垂直参考线（从右至左收紧吞吐上限）**：
  1. **拓扑决定的吞吐上限**（Throughput given by topology）：由物理链路与对分带宽决定的理论最高吞吐；
  2. **路由算法决定的吞吐上限**（Throughput given by routing）：受路由负载均衡能力限制后的可达吞吐；
  3. **饱和吞吐量**（Saturation throughput，given by flow control）：受缓冲管理与流控机制（如阻塞、信用返还）进一步制约后的实际吞吐上限，即绿色曲线的垂直渐近线位置。

---

## 3. 主流互连网络拓扑结构全景

### Slide 16 · 章节过渡：互连拓扑

![Slide 16：互连拓扑章节封面](/assets/slides/15_interconnects/slide-16.jpg)

- **本节主题**：互连拓扑（Interconnect topologies）。以下将逐一分析并行计算系统中最具代表性的各类片上与集群拓扑结构。

---

### Slide 17 · 丰富多样的网络拓扑家族

![Slide 17：常见互连网络拓扑列表](/assets/slides/15_interconnects/slide-17.jpg)

- 常见的互连网络拓扑包括但不限于：
  - **总线**（Bus）
  - **交叉开关**（Crossbar）
  - **环形**（Ring）
  - **树形**（Tree）
  - **Omega 网络**（Omega）
  - **超立方体**（Hypercube）
  - **网格**（Mesh）
  - **环面**（Torus）
  - **蝶形网络**（Butterfly）
  - 以及更多衍生拓扑（`...`）

---

### Slide 18 · 总线互连

![Slide 18：总线互连优缺点与结构示意图](/assets/slides/15_interconnects/slide-18.jpg)

- **优点**（Good）：
  - 设计简单（Simple design）；
  - 当节点数较少时具有极高的成本效益（Cost effective for a small number of nodes）；
  - 易于实现缓存一致性（借助总线监听机制，via snooping）。
- **缺点**（Bad）：
  - **严重竞争**（Contention）：所有节点同时争抢同一条共享总线；
  - **带宽受限**（Limited bandwidth）：所有节点共用同一组导线，任意时刻只能进行一次通信（one communication at a time）；
  - **高电气负载**（High electrical load）：挂接节点越多，总线的容性负载越大，导致工作频率受限、功耗升高（low frequency, high power）。
- **底部示意图**：5 个绿色节点 `0`、`1`、`2`、`3`、`4` 并联挂载在同一条水平共享总线上。

---

### Slide 19 · 交叉开关互连

![Slide 19：8 节点交叉开关互连优缺点与矩阵示意图](/assets/slides/15_interconnects/slide-19.jpg)

- **基本定义**：每个节点都直接连接到其他每一个节点，是一种**非阻塞的间接网络**（non-blocking, indirect）。
- **优点**（Good）：
  - $O(1)$ 恒定低延迟与极高带宽（$O(1)$ latency and high bandwidth）。
- **缺点**（Bad）：
  - **不可扩展**：需要 $O(N^2)$ 个交叉点开关（Not scalable: $O(N^2)$ switches）；
  - **硬件成本高**（High cost）；
  - **大规模仲裁困难**（Difficult to arbitrate at scale）。
- **左下角批注**（虚线箭头指向“大规模仲裁困难”）：
  - 交叉开关的调度算法与高效硬件实现至今仍是活跃的研究领域（Crossbar scheduling algorithms / efficient hardware implementations are still active research areas）。
- **右侧图示与底部注记**：
  - 展示一个 **8 节点交叉开关网络**（`8-node crossbar network (N=8)`）：左侧为输入节点 `0`–`7`，顶部为输出节点 `0`–`7`（带梯形接收接口），8 行与 8 列的 64 个交叉点处均布置一个橙色开关。
  - **底部注记**：为清晰展示，本图中每个节点绘制了两次（分别位于左侧和顶部）。

---

### Slide 20 · 交叉开关互连（展开布线视图）

![Slide 20：单副本回环布线的 8 节点交叉开关详图](/assets/slides/15_interconnects/slide-20.jpg)

- **副标题说明**：本页给出比上一页更详尽的物理连接示意图（Here is a more verbose illustration than that on previous slide）。
- **图示解读**：
  - 与 Slide 19 将节点分别画在左、上两侧不同，本图仅在左侧绘制**唯一一份**节点 `0`–`7`。
  - 每个节点的发送端口向右延伸出一条水平总线（行），穿过 8 个橙色交叉点；而交叉矩阵上方的 8 条垂直列线（编号 `0`–`7`）则全部向上绕回左侧，依次接回对应的节点 `0`–`7`。
  - 这种展开视图直观揭示了交叉开关在真实芯片版图上高昂的全局长线布线与面积开销。

---

### Slide 21 · 真实芯片案例：Oracle / Sun SPARC 多核交叉开关

![Slide 21：Sun SPARC T2 与 Oracle SPARC T5 芯片版图中的交叉开关面积对比](/assets/slides/15_interconnects/slide-21.jpg)

- **标题**：Oracle（前 Sun 公司）的现代多核处理器中均采用了交叉开关互连。
- **左右芯片版图对比**：
  - **左图：Sun SPARC T2（8 核，8 个 L2 缓存体）**：芯片上下两侧共排布 8 个 SPARC 核心，左右两侧分布 8 个 L2 数据体（L2 Data Bank 0–7）与 4 个内存控制器（MCU0–3），芯片正中央的 **CCX**（CPU-Cache Crossbar）负责连接全部 8 个核心与 8 个 L2 缓存体。
  - **右图：Oracle SPARC T5（16 核，8 个 L3 缓存体）**：左右两侧各布置 8 个 SPARC 核心（共 16 核）与 4 个 MCU，中央区域为 8 个 L3 缓存体、一致性控制模块（Coherence）、PCIe Gen3 接口以及正中的 **Cross Bar**。
- **底部核心观察**（黑色双箭头分别指向 T2 的 CCX 与 T5 的 Cross Bar）：
  - **请注意：交叉开关（CCX）所占据的芯片硅片面积大约相当于一整个处理器核心！**（Note that crossbar (CCX) occupies about the same chip area as a core.）这直观印证了交叉开关面积随 $O(N^2)$ 增长的硬件代价。

---

### Slide 22 · 环形拓扑

![Slide 22：环形互连拓扑优缺点、应用案例与结构图](/assets/slides/15_interconnects/slide-22.jpg)

- **优点**（Good）：
  - 结构简单（Simple）；
  - 成本低廉：$O(N)$ 硬件开销（Cheap: $O(N)$ cost）。
- **缺点**（Bad）：
  - 延迟较高：$O(N)$ 跳数（High latency: $O(N)$）；
  - 随着节点不断增加，**对分带宽始终保持恒定**，带来严重的可扩展性瓶颈（Bisection bandwidth remains constant as nodes are added, scalability issue）。
- **典型工业界应用**：
  - 应用于现代 Intel 处理器架构，例如 **Core i7**；
  - 亦应用于 **IBM CELL Broadband Engine**（9 核处理器，包含 1 个 PPE 与 8 个 SPE）。
- **右侧图示**：4 个绿色节点 `0`、`1`、`2`、`3` 各自通过一个橙色交换机串联在一个闭合的环形总线上。

---

### Slide 23 · 真实芯片案例：Intel 环形互连（Sandy Bridge）

![Slide 23：Intel Sandy Bridge 四环片上互连架构详图](/assets/slides/15_interconnects/slide-23.jpg)

- **架构背景**：引入自 **Intel Sandy Bridge** 微架构。
- **四条独立的功能环**（Four rings）：
  - **请求环**（request）
  - **监听环**（snoop）
  - **确认环**（Ack）
  - **数据环**（data，宽 32 bytes）
- **六个互连节点**（Six interconnect nodes）：
  - 4 个 L3 缓存切片（slices，图中每片容量 2 MB，分别紧邻 1 个处理器核 Core）+ 1 个**系统代理**（System Agent，位于顶部）+ 1 个**集成显卡**（Graphics，位于底部）。
- **双接入设计**：
  - 每个 L3 缓存体都与环形总线相连两次（Each bank of L3 connected to ring bus twice；图中可见每个 L3 切片的横向橙色接口横跨跑道形四环的左右两侧，可同时支持顺时针与逆时针双向访问）。
- **理论峰值带宽**：
  - 在 $3.4\text{ GHz}$ 主频下，核心到 L3 缓存的理论峰值带宽约为 **$435\text{ GB/sec}$**（计算依据：4 个核心各自访问本地切片时，每周期传输 $32\text{ B}$，合计 $4 \times 32\text{ B} \times 3.4\text{ GHz} \approx 435.2\text{ GB/s}$）。
  - 前提条件：每个核心恰好都在访问其本地 L3 切片（When each core is accessing its local slice）。

---

### Slide 24 · 二维网格拓扑

![Slide 24：2D 网格拓扑特性、应用场景与 8×8 结构图](/assets/slides/15_interconnects/slide-24.jpg)

- **核心特性**：
  - 属于**直连网络**（Direct network）；
  - 天然契合基于网格的并行应用程序中的空间局部性（Echoes locality in grid-based applications）；
  - **$O(N)$ 硬件成本**（$O(N)$ cost）；
  - **平均延迟为 $O(\sqrt{N})$**（Average latency: $O(\sqrt{N})$）；
  - **易于在二维芯片平面上布局**：所有相邻节点间均采用等长短链路（Easy to lay out on chip: fixed-length links）；
  - **路径多样性高**（Path diversity）：消息从源节点到目的节点存在多条可选路径，有利于负载均衡与容错。
- **实际应用案例**（Used by）：
  - **Tilera** 多核处理器（如 TILE64 / TILE-Gx 系列）；
  - **Intel 原型芯片**（Prototype Intel chips，例如 80 核 Teraflops 原型与 48 核 SCC；后续 Xeon 商业服务器多核处理器亦全面转向 2D Mesh）。
- **右侧图示**：$8 \times 8$ 的 **2D Mesh**，由 64 个橙色交换机和 64 个绿色端点规则排列组成。

---

### Slide 25 · 二维环面拓扑

![Slide 25：2D 环面拓扑引入回环链路的设计权衡与 4×4 结构图](/assets/slides/15_interconnects/slide-25.jpg)

- **设计动机**：
  - 在普通网格拓扑中，节点的通信特性因所处位置（靠近网络边缘还是网络中心）而存在明显差异；**环面拓扑**（Torus）通过在边界节点间引入首尾回环链路来消除这种不对称性。
- **成本与性能权衡**：
  - 硬件成本仍为 **$O(N)$**，但高于普通二维网格（Still $O(N)$ cost, but higher cost than 2D grid）；
  - 相比网格具有**更高的路径多样性与更高的对分带宽**（2D Torus 对分带宽为同规模 2D Mesh 的 2 倍，且直径减半）；
  - **实现复杂度更高**（Higher complexity）：
    - 在二维芯片平面上难以布局（Difficult to layout on chip）；
    - 存在**链路长度不等**的问题（Unequal link lengths，边界回环导线跨越整行或整列，长线延迟高；工程上常采用“折叠环面 Folded Torus”交错摆放节点以均衡线长）。
- **右侧图示**：$4 \times 4$ 的 **2D Torus**，在 4×4 网格基础上增加了 4 条红色横向回环链路和 4 条蓝色纵向回环链路。

---

### Slide 26 · 树形拓扑：H-Tree 与胖树

![Slide 26：H-Tree 平面布局与胖树根部加宽链路示意图](/assets/slides/15_interconnects/slide-26.jpg)

- **核心特性**：
  - 平面化的层级拓扑结构（Planar, hierarchical topology）；
  - 与网格和环面类似，在通信流量具有良好局部性时表现出色（Like mesh/torus, good when traffic has locality）；
  - **通信延迟为 $O(\lg N)$**（Latency: $O(\lg N)$）；
  - 采用**胖树**（fat trees）缓解普通树结构在根节点附近带宽不足的问题，即在越靠近树根的层级配置更高带宽的链路（higher bandwidth links near root）。
- **下方双图解读**：
  - **左图（H-Tree）**：16 个绿色叶节点（`0`–`15`）按递归的英文字母“H”形排列在二维平面上，由 5 个橙色交换机层级互联，常用于芯片时钟树与片上低偏斜分布网络。
  - **右图（Fat Tree，胖树）**：8 个绿色叶节点（`0`–`7`）两两接入底层 4 个交换机，再向上汇入顶层 2 个交换机；图中越往上层黑色连线越粗，直观表示链路带宽逐级加倍，从而保持网络对分带宽不随层级收敛而萎缩。

---

### Slide 27 · 超立方体拓扑

![Slide 27：0D 至 4D 超立方体递归演化与二进制编码标注图](/assets/slides/15_interconnects/slide-27.jpg)

- **核心特性**：
  - **低延迟**：$O(\lg N)$；
  - **节点度数 / 基数**（Radix）：$O(\lg N)$（对于 $d$ 维超立方体，$N = 2^d$，每个节点连接 $d = \lg N$ 条链路）；
  - **链路总数**：$O(N \lg N)$。
- **历史上的经典并行机案例**：
  - 20 世纪 80 年代加州理工学院（Caltech）研制的 64 核 **Cosmic Cube** 并行计算机采用了 **6D 超立方体**（$2^6 = 64$）；
  - **SGI Origin** 共享存储多处理器系统也采用了超立方体互连拓扑。
- **右侧双图解读**：
  - **上方演化图**：依次展示从 `0-D`（1 个节点）、`1-D`（2 个节点）、`2-D`（4 个节点的正方形）、`3-D`（8 个节点的立方体）到 `4-D`（16 个节点，由两个 3-D 立方体对应顶点相连构成）的递归构造过程。
  - **下方 4-D 编码图**：16 个顶点用 4 位二进制数 `0000` 至 `1111` 编号；任意两个节点之间存在物理链路，当且仅当二者的二进制编号**恰好相差 1 位**（汉明距离为 1）。这种编码规则使路由极其简洁（每次翻转一个与目标不同的比特位，最多 $\lg N$ 跳必达）。

---

### Slide 28 · 多级对数网络

![Slide 28：8 节点三级 Omega 多级对数互连网络详图](/assets/slides/15_interconnects/slide-28.jpg)

- **核心特性**：
  - 属于**间接网络**，终端节点之间经过多级交换机（Indirect network with multiple switches between terminals）；
  - **硬件成本**：$O(N \lg N)$（共有 $\lg N$ 级，每级 $N/2$ 个 $2\times 2$ 交换机）；
  - **通信延迟**：$O(\lg N)$；
  - **常见变体**：Omega 网络、蝶形网络（butterfly）、Clos 网络等（Many variations: Omega, butterfly, Clos networks, etc.）。
- **下方图示解读（Omega Network）**：
  - 展示一个 8 节点（`0`–`7`，对应 3 位二进制编码 `000`–`111`）的 **Omega 网络**。
  - 左右两侧为输入与输出端点，中间包含 $\log_2 8 = 3$ 级、每级 4 个 $2 \times 2$ 橙色交换机，相邻两级之间通过相同的“完美洗牌”（perfect shuffle）连线互连。
  - 路由时仅需逐位检查目的节点的二进制地址（第 1 级看最高位，第 2 级看中间位，第 3 级看最低位：`0` 走上输出端口，`1` 走下输出端口），即可在 3 跳内自动送达目标节点。

---

### Slide 29 · 小结回顾：主流网络拓扑横向对比

![Slide 29：交叉开关、多级对数网络与网格拓扑核心参数对比表](/assets/slides/15_interconnects/slide-29.jpg)

下表完整还原了本页对三种代表性拓扑（上方配图依次为 8 节点交叉开关、8 节点三级 Omega 网络、$8\times 8$ 二维网格）的核心维度对比：

| 拓扑结构（Topology） | 交叉开关（Crossbar） | 多级对数网络（Multi-stage log.） | 网格（Mesh） |
| :--- | :--- | :--- | :--- |
| **直连 / 间接（Direct/Indirect）** | 间接（Indirect） | 间接（Indirect） | 直连（Direct） |
| **阻塞 / 非阻塞（Blocking/Non-blocking）** | 非阻塞（Non-blocking） | 阻塞（Blocking；注：课堂讨论的 Omega 网络为阻塞，其他部分变体如 Clos 可做到非阻塞） | 阻塞（Blocking） |
| **硬件成本（Cost）** | $O(N^2)$ | $O(N \lg N)$ | $O(N)$ |
| **通信延迟（Latency）** | $O(1)$ | $O(\lg N)$ | $O(\sqrt{N})$（平均，average） |

---

## 4. 缓冲机制、流控协议与路由算法

### Slide 30 · 章节过渡：缓冲与流控

![Slide 30：缓冲与流控章节封面](/assets/slides/15_interconnects/slide-30.jpg)

- **本节主题**：缓冲与流控（Buffering and flow control）。接下来将从交换方式、通信粒度、数据包格式出发，系统剖析存储转发、直通、虫洞流控与虚拟通道的工作原理。

---

### Slide 31 · 电路交换 vs. 分组交换

![Slide 31：电路交换与分组交换机制对比及电话接线员/邮局类比](/assets/slides/15_interconnects/slide-31.jpg)

- **电路交换**（Circuit switching）：在发送消息之前，先在发送方与接收方之间建立完整路径并预先获取沿途全部资源。
  - 先建立路由（预留沿途链路），随后再发送整条消息的所有数据；
  - 传输阶段带宽利用率高（无逐包链路管理开销，no per-packet link mgmt overhead）；
  - 存在建立与拆除路径的额外开销（setup/tear down path overhead）；
  - 预留独占链路容易导致网络整体利用率低下（low utilization）。
  - **右上方配图类比**：传统人工电话总机接线员，通话前必须手动插接整条专用线路。
- **分组交换**（Packet switching）：以单个数据包为单位动态做出路由决策。
  - 每个数据包独立选路（同一消息的不同包甚至可能经过不同的网络链路）；
  - 只要某条链路处于空闲状态，就有机会立即用来传输数据包，链路利用率高；
  - 传输过程中需要动态交换与路由判决逻辑带来的硬件开销；
  - 无需事先建立与事后拆除路径的开销（No setup/tear down overhead）。
  - **右下方配图类比**：邮政投递系统，每封信件按信封地址独立分拣与派送。

---

### Slide 32 · 电路交换路由详解

![Slide 32：电路交换路由的预留链路示意图及代价与收益](/assets/slides/15_interconnects/slide-32.jpg)

- **粗粒度资源分配**（High-granularity resource allocation）：
  - 核心思想：为一条消息沿整个网络路径**预先分配**（pre-allocate）所有跨多个交换机的链路资源，即“建立一条流”（setup a flow）。
  - **中部示意图**：一排 5 个橙色交换机中，从 `Source`（源）经两个中间交换机到 `Dest`（目的）的三段链路全部以红色粗线标示为**已预留链路**（Reserved Link），而 `Dest` 右侧链路保持未占用。
- **代价**（Costs）：
  - 需要专门的建立阶段（发出探测报文 `probe`）来搭建路径，并在消息发送完毕后执行拆除操作以释放资源；
  - **链路利用率较低**：两条消息的传输无法共享同一条链路（即便在传输过程中，预分配路径上的某些资源已经不再被实际使用，其他消息也无法复用）。
- **收益**（Benefits）：
  - 由于资源已预先独占分配，数据传输期间**不存在任何竞争**，因此路由器**无需设置数据缓冲**（no need for buffering）；
  - 支持**任意长度的消息**（一旦路径建立完毕，即可持续发送数据直到结束）。

---

### Slide 33 · 通信粒度层级

![Slide 33：消息、数据包与微片三层通信粒度定义](/assets/slides/15_interconnects/slide-33.jpg)

- **消息**（Message）：
  - 网络客户端（例如处理器核心、主存）之间的逻辑传输单元；
  - 一条消息可以拆分为多个数据包进行传输。
- **数据包 / 分组**（Packet）：
  - 互连网络层面的传输单元；
  - 一个数据包可以进一步拆分为多个微片（flits）传输（后文详述）。
- **微片**（Flit，flow control digit）：
  - 数据包被切分为更小的单元，称为 **flit**；
  - **Flit**（流控数字，flow control digit）是网络中进行流量控制的基本单元；
  - Flit 成为网络中路由转发与缓冲分配的**最小粒度**（minimum granularity of routing/buffering）。

---

### Slide 34 · 数据包格式

![Slide 34：数据包头、有效载荷与包尾结构图](/assets/slides/15_interconnects/slide-34.jpg)

- **一个数据包由三部分组成**：
  - **包头**（Header）：
    - 包含路由信息与控制信息；
    - 置于数据包的最前端，使路由器能够尽早启动转发决策（原片笔误作 `to router`，意为 `so router can start forwarding early`）。
  - **有效载荷 / 包体**（Payload/body）：
    - 承载实际需要发送的数据内容。
  - **包尾**（Tail）：
    - 包含控制信息，例如错误校验码（error code）；
    - 通常置于数据包末尾，以便在数据发出的同时“边发边算”（generated "on the way out"）——发送方在推送有效载荷的同时动态计算校验和（checksum），并在最后追加到包尾。
- **底部结构图**：水平长条 `Packet` 从左到右依次划分为灰色 `Header`、白色 `Payload/body` 与灰色 `Tail`。

---

### Slide 35 · 不同格式的数据包与层级拆解

![Slide 35：Dally 与 Towles 经典教材中的变长数据包周期格式与 Message-Packet-Flit-Phit 层级图](/assets/slides/15_interconnects/slide-35.jpg)

- **简单格式示例**（图源：William J. Dally & Brian Towles 经典教材 *Principles and Practices of Interconnection Networks*）：
- **左下角变长数据包按周期传输表**（每周期宽 18 bits：2-bit `Type` 字段 + 16-bit `Data` 字段，其中头周期内 `Data` 分为 6-bit `dest` 与 10-bit `unused`）：

| 周期（Cycle） | Type（2 bits） | Data（6 bits + 10 bits 或 16 bits） | 所属数据包说明 |
| :---: | :---: | :--- | :--- |
| 1 | `H` | `dest`（6b） \| `unused`（10b） | 3 字数据包（3-word packet，含 2 个载荷字） |
| 2 | `P` | `data`（16b） | 同上（第 1 个载荷字） |
| 3 | `P` | `data`（16b） | 同上（第 2 个载荷字） |
| 4 | `N` | `unused` | 空闲周期（Idle） |
| 5 | `H` | `dest`（6b） \| `unused`（10b） | 1 字数据包（1-word packet，无载荷，如纯控制/确认包） |
| 6 | `H` | `dest`（6b） \| `unused`（10b） | 2 字数据包（2-word packet，含 1 个载荷字） |
| 7 | `P` | `data`（16b） | 同上（载荷字） |

- **右上方数据层级展开图**：
  - **Message**（消息）被切分为若干 **Packet**（数据包）；
  - **Packet** 由头微片（Head flit，包含由路由信息 `RI` 与序列号 `SN` 构成的 `Header`）、若干体微片（Body flit）以及尾微片（Tail flit）组成；
  - **Flit**（微片）内部带有 `Type` 字段（标识 Head、body、tail 或单微片包 H&T）以及虚拟通道标识 `VC`，并进一步按物理链路宽度拆分为若干 **Phit**。
- **图注定义**：**Phit** 即物理传输数字（physical transfer digits），代表单个时钟周期内能够在物理信道导线上传输的比特宽度。

---

### Slide 36 · 处理链路竞争

![Slide 36：两数据包争抢同一输出链路的竞争场景与三种应对策略](/assets/slides/15_interconnects/slide-36.jpg)

- **竞争场景**（Scenario）：两个数据包需要在同一时刻被路由到同一条输出链路上（右图展示红色 `Packet 1` 从上方进入路由器并左转，蓝色 `Packet 2` 从右侧进入并直行向左，二者同时争抢西向输出链路）。
- **三种可选应对策略**（Options）：
  - **缓冲**（Buffer）：将其中一个数据包暂存到缓冲区，稍后再经该链路发送；
  - **丢弃**（Drop）：直接丢弃其中一个数据包（需由上层协议重传）；
  - **重路由 / 偏转**（Reroute / deflection）：将竞争失败的数据包临时导向另一条空闲但非最短路径的输出链路。
- **本讲范围**：本讲仅讨论**缓冲机制**（we only consider buffering\*）。
- **底部脚注**：\*不过近期研究也探索了结合偏转路由的无缓冲网络（bufferless networks with deflection routing），将其作为多核片上处理器的一种高能效互连方案（注：如 Onur Mutlu 团队提出的 BLESS 架构）。

---

### Slide 37 · 存储转发流控（基于数据包）

![Slide 37：存储转发路由机制与 2×3 路由器网格包缓冲示意图](/assets/slides/15_interconnects/slide-37.jpg)

- **核心机制**：
  - 整个数据包必须被**完整地拷贝并存入**当前网络交换机后，才允许开始向下一跳节点转发；
  - 流控的基本单元是**整个数据包**（Flow control unit is an entire packet）：
    - 来自同一条消息的不同数据包可以选择不同路径，但单个数据包内的所有数据必须沿同一路径传输；
  - 每个路由器都必须配备足以容纳**整个数据包**的缓冲空间（Requires buffering for entire packet in each router）；
  - **单包延迟很高**：
    $$\text{Latency} = \text{单条链路上的整包传输时间} \times \text{网络跳数（distance）}$$
- **示意图解读**：
  - 展示一个 $2 \times 3$ 路由器网格，左上角为 `Source`（源），右下角为 `Destination`（目的），路径经过 3 条红色 `Busy Link`（共 3 跳）。
  - 沿途每个路由器内部都设有一个可装下完整 4 单元数据包（`One packet`）的 **Packet Buffer**（包缓冲区）。
- **致学生注记**：课堂讲授时本页包含分步动画，此处静态呈现的最终叠加画面无法完整演示存储转发的逐跳时序过程（请配合课程录像理解）。

---

### Slide 38 · 直通流控（同样基于数据包）

![Slide 38：直通流控机制与存储转发延迟量化对比（12 单位 vs. 6 单位）](/assets/slides/15_interconnects/slide-38.jpg)

- **核心机制**（Cut-through flow control，又称虚拟直通 Virtual Cut-Through）：
  - 交换机一旦接收到**数据包头**（packet header），无需等待包尾到达，便立即开始在下一跳链路上转发数据（包头中已确定了该包所需的链路带宽以及路由方向）；
  - **效果**：显著降低了传输延迟（reduced transmission latency）。
  - **课堂思考题**：在高竞争（high contention）条件下，直通路由会退化为存储转发，**为什么？**（下一页给出完整解答。）
- **底部延迟定量对比**（以图中 3 跳路径、单包长度 4 时间单位为例）：
  - **上一页存储转发方案**：$3\text{ 跳} \times 4\text{ 单位时间/跳} = 12\text{ 单位时间}$；
  - **直通方案**：包头抵达目的地所需的 $3\text{ 步延迟} + \text{数据包其余部分抵达所需的 } 3\text{ 单位时间} = 6\text{ 单位时间}$（延迟直接减半）。
- **致学生注记**：本页在课堂上同样为动画演示，静态最终帧未能完整呈现逐拍流水推进过程（请参考课程录像）。

---

### Slide 39 · 直通流控的阻塞退化与缓冲代价

![Slide 39：直通流控在输出链路阻塞时退化为存储转发的原理说明](/assets/slides/15_interconnects/slide-39.jpg)

- **输出链路阻塞时的行为**（直接回答上一页的思考题）：
  - 如果当前交换机的输出链路被阻塞（无法转发包头），数据包的后续尾部字节仍可继续从上游链路流入当前交换机；
  - **最坏情况**：整条消息/整个数据包会被完全吸收并囤积在单个阻塞交换机的缓冲区内——此时**直通流控完全退化为存储转发**（cut-through flow control degenerates to store-and-forward in this case）；
  - **硬件代价**：因此，直通流控依然要求每个交换机为**整个数据包**提供足够的缓冲空间，与存储转发完全相同（Requires switches to have buffering for entire packet, just like store-and-forward）。

---

### Slide 40 · 虫洞流控：引入微片粒度

![Slide 40：虫洞流控中的 Message-Packet-Flit 切分示意图](/assets/slides/15_interconnects/slide-40.jpg)

- **微片**（Flit，flow control digit）：
  - 数据包被进一步拆分为更小的单元，称为 **flit**；
  - Flit（流控数字）是网络中进行流量控制的基本单元；
  - Flit 成为路由转发与缓冲管理的**最小粒度**；
  - **回顾对比**：在此之前（存储转发与直通路由中），**数据包**同时既是传输粒度，也是流控和缓冲的粒度。而在虫洞流控中，路由器只需以 **flit** 为单位分配缓冲，大幅缩减片上 SRAM 面积与功耗。
- **底部结构图**：一条 `Message` 包含两个 `Packet`，每个 `Packet` 从左到右由 1 个橙色 `Head Flit`、6 个灰色体 `Flit` 与 1 个黄色 `Tail Flit` 顺序构成。

---

### Slide 41 · 虫洞流控的流水线推进机制

![Slide 41：虫洞流控四微片流水线传输示意图与尺蠖类比](/assets/slides/15_interconnects/slide-41.jpg)

- **核心工作规则**：
  - 路由信息**仅存在于头微片**（head flit）中；
  - 体微片（body flits）紧随头微片沿其开辟的通道前进，尾微片（tail flit）紧随体微片之后（原片笔误作 `flows body`，意为 `follows body`）并在通过后释放沿途通道资源；
  - **如果头微片发生阻塞，整个数据包的其余微片全部就地停步**（If head flit blocks, rest of packet stops）；
  - **完全流水线化传输**（Completely pipelined transmission）：
    - **思考题**：对于长消息，其传输延迟几乎完全独立于网络距离（跳数），**为什么？**
    - **原理解析**：设网络跳数为 $D$、数据包微片数为 $L$（每跳 1 周期），则虫洞流控总延迟为 $T = D + (L - 1)$。当消息很长（$L \gg D$）时，序列化传输时间 $L$ 占主导地位，路径跳数 $D$ 的占比微乎其微。
- **图示解读**：
  - 右上方配以树枝上蜿蜒前行的绿色尺蠖（inchworm）照片，形象诠释“虫洞”一词的来源——数据包像虫子一样头尾相连地跨越多个路由器。
  - 下方 $2 \times 3$ 路由器网格中，每个路由器仅需极小的单微片缓冲区（**Flit Buffer**）。以左侧 4 微片数据包 `[T | B1 | B0 | H]` 为例：当头微片 `H` 已抵达右下角 `Destination` 时，两个体微片 `B0`、`B1` 分别位于路径的中间两台路由器中，而尾微片 `T` 仍在左上角 `Source` 处，3 条红色 `Busy Link` 同时处于并行传输状态。

---

### Slide 42 · 虫洞流控的痛点：队头阻塞

![Slide 42：3×3 网格中灰色阻塞包导致蓝色包发生队头阻塞的示意图](/assets/slides/15_interconnects/slide-42.jpg)

- **图示详解（Head-of-Line Blocking，HoL 阻塞）**：
  - 展示一个 $3 \times 3$ 路由器网格，每个路由器带有 `Flit Buffer`。
  - **灰色数据包被下游阻塞**：灰色数据包的微片分布在“中左 → 中中 → 中右 → 右下”4 台路由器中；其头微片位于右下角路由器，正被下方标红的繁忙链路阻塞而无法前进（`Head flit for gray packet: blocked waiting for this busy link`）。
  - **上游链路被白白锁定**：由于虫洞流控下头微片一停则全身就地停步，灰色包身后已经占据的 3 条物理链路（中左-中中、中中-中右、中右-右下）全部陷入**空闲但已被预留占用**（`Idle link (reserved)`）的状态，既没有传输灰色数据，也不允许其他流量使用。
  - **蓝色数据包无辜受阻**：一条蓝色数据包经“上左 → 上中 → 上右”进入“中右”路由器，其目标路径是向下经过“中右-右下”链路再转向东侧的空闲链路抵达目的地（`Blue flits to be routed this way to their dest (this link is free)`）。尽管蓝色包的目标出路完全空闲，但它的头微片在“中右”路由器的缓冲区中排在卡死的灰色包微片之后，只能被迫停滞（`Head flit for blue packet: route is free, but blocked behind gray packet in buffer`）。这就是典型的**队头阻塞**问题。

---

### Slide 43 · 虚拟通道流控

![Slide 43：虚拟通道将单个输入缓冲拆分为多队列复用物理链路的示意图](/assets/slides/15_interconnects/slide-43.jpg)

- **核心思想**（Virtual channel flow control）：
  - 在**单条物理通道**上时分复用多个逻辑通信操作（Multiplex multiple operations over single physical channel）；
  - 将交换机的输入缓冲区划分为**多个独立的缓冲区**（虚拟通道），共同共享同一条物理链路（Divide switch's input buffer into multiple buffers sharing a single physical channel）；
  - **有效缓解队头阻塞**（Reduces head-of-line blocking）。
- **下方图示解读**：
  - 两台相邻的橙色交换机各自将输入缓冲拆分为 `Buf 0`（承载蓝色 0 号流）与 `Buf 1`（承载灰色 1 号流），两个虚拟通道共享中间同一条物理水平链路。
  - 灰色虚线所示的 **1 号流数据包**（`Packet in flow 1`）在右侧交换机的 `Buf 1` 中因向南输出链路繁忙而被阻塞等待（`Blocked waiting for this link`）；
  - 与此同时，蓝色实线所示的 **0 号流数据包**（`Packet in flow 0: transmitting`）得以绕过阻塞的 `Buf 1`，通过独立的 `Buf 0` 自由借用中间那条共享物理链路，顺畅地从右侧交换机的东向链路输出。
- **底部文献引用**：参见 William J. Dally 经典论文 *"Virtual Channel Flow Control"*（ISCA 1990）。

---

### Slide 44 · 虚拟通道的其他重要用途

![Slide 44：虚拟通道用于死锁避免与流量优先级服务质量保障](/assets/slides/15_interconnects/slide-44.jpg)

- **死锁避免**（Deadlock avoidance）：
  - 可用于打破网络资源的循环依赖（break cyclic dependency of resources）；
  - **协议级防死锁**：强制让请求消息（requests）与响应消息（responses）使用不同的虚拟通道，从而防止请求-响应环路引发协议死锁；
  - **逃生虚拟通道**（Escape VCs）：至少保留一条采用无死锁路由算法（如维序路由）的虚拟通道，作为高自由度自适应路由的兜底逃生通道。
- **流量类别的优先级调度**（Prioritization of traffic classes）：
  - 提供**服务质量保障**（quality-of-service, QoS guarantees）；
  - 赋予部分虚拟通道比其他虚拟通道更高的仲裁优先级（例如优先保障延迟敏感的缓存一致性控制包或实时流）。

---

### Slide 45 · 经典路由算法示例

![Slide 45：维序 XY 路由、Valiant 随机路由与自适应路由要点](/assets/slides/15_interconnects/slide-45.jpg)

- **维序路由——XY 路由**（Dimension order – XY）：
  - 最经典的确定性静态路由：在二维网格中先沿 X 维度路由直至与目标横坐标对齐，再沿 Y 维度路由直达目的节点；简单廉价且天然无死锁，但无法绕开局部拥塞热点。
- **Valiant 算法**（Valiant's Algorithm）：
  - **随机选择一个中间节点**进行两阶段转发（Randomly pick an intermediate node to send）：消息先从源节点路由至随机中间节点，再从该中间节点路由至真正目的节点。通过将最坏情况的对抗性流量转化为近似均匀流量，极大改善负载均衡，代价是平均跳数翻倍、丧失局部性。
- **自适应路由**（Adaptive）：
  - 根据网络实时拥塞状态动态选路，设计中面临三大关键考量：
    - **局部信息 vs. 全局信息**（Local versus global knowledge）：仅凭本地路由器队列长度决策开销小但视野受限，全局信息更精准但收集延迟高；
    - **背压机制**（Backpressure）：下游拥塞信号逐级向上游传导以引导绕行与限流；
    - **活锁风险**（Danger of livelock）：若非最短路径自适应路由反复偏转数据包，可能导致数据包在网络中无限兜圈而永远无法抵达目的地。

---

## 5. 前沿研究方向与全讲总结

### Slide 46 · 当前前沿研究主题

![Slide 46：异构芯粒、AI 赋能片上网络及三维堆叠/光子/FPGA 新兴互连技术](/assets/slides/15_interconnects/slide-46.jpg)

- **异构芯粒**（Heterogeneous Chiplets）：
  - 高效互连不同工艺、不同功能的小尺寸芯粒（Connecting different, smaller chips），形成封装级网络（Network-in-Package）。
- **面向片上网络的机器学习**（ML for NoCs）：
  - 利用机器学习辅助探索更优的片上网络架构设计，并在运行时动态适应不断变化的通信负载（Better designs, adapting to loads）。
- **新兴硬件技术**（New/emerging technologies）：
  - **芯片堆叠 / 三维集成电路**（Die stacking / 3D chips）：引入垂直硅通孔（TSV）将二维平面互连拓展至三维，显著缩短全局线长与跳数；
  - **光子片上网络**（Photonic networks-on-chip）：使用硅基光波导（optical waveguides）取代传统金属导线，以极低传输损耗与超高波分复用带宽突破电互连的功耗与延迟墙；
  - **可重构器件（FPGA）**：针对特定应用通信模式定制专属互连网络（参见 CMU 相关研究项目：**CONNECT**、**CoRAM**、**Shrinkwrap**）。

---

### Slide 47 · 全讲总结

![Slide 47：互连网络专题核心结论总结](/assets/slides/15_interconnects/slide-47.jpg)

- **现代多处理器中，互连网络性能对整机系统性能起决定性作用**：
  - 共享总线无法扩展至大规模节点；
  - 历史上，互连网络主要指连接处理器插槽、主板与机架的片外网络（off-chip network）；
  - 如今，所有这些经典网络设计问题都已全面应用于**片上网络**（on-chip networks）的设计之中。
- **不同网络拓扑在性能、成本与复杂度之间存在显著权衡**：
  - 例如交叉开关（crossbar）、环形（ring）、网格（mesh）、环面（torus）、多级网络（multi-stage network）、胖树（fat tree）与超立方体（hypercube）。
- **核心工程挑战在于如何在网络中高效路由与传输数据**：
  - 互连资源极其宝贵（**通信的代价非常高昂！**）；
  - **基于微片的流控机制**（Flit-based flow control）：通过细粒度流量控制充分榨取可用物理链路带宽；
  - **延伸阅读方向**（本课未展开但极具深度）：服务质量保障（quality-of-service）、优先级调度（prioritization）、可靠性（reliability）、死锁（deadlock）与活锁（livelock）等专题。
