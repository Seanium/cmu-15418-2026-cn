本精学导读面向并行体系结构与系统工程实战，将 Lecture 19 的虚拟内存与多核 TLB 一致性拆解为可量化、可推演的硬件机制。在前面几讲中，我们聚焦于多核数据通路（L02–L05）、缓存一致性协议（L10–L12）与片上互连同步（L15–L18）；而本讲揭示的是**数据访存发生之前的关键隐性瓶颈——地址翻译子系统（Address Translation Subsystem）**。在百 GB 级图计算、内存数据库、云计算虚拟机与大规模 AI 推理/训练集群中，地址翻译延迟与跨核 TLB 一致性风暴往往直接决定系统的端到端扩展性上限。

---

## 1. 全栈定位：为什么虚拟内存会成为并行系统的“第一道墙”？

在一台现代多核服务器中，任意一条普通的 `LOAD`/`STORE` 指令在抵达 L1 数据缓存之前，都必须完成 $\text{VA} \to \text{PA}$ 的地址翻译。当硬件演进呈现出极端不对称的缩放趋势时，**地址翻译墙（The Address Translation Wall，Zhao et al., ISCA '23）**随之爆发：

- **主存容量指数级膨胀**：单机 DRAM 从早年的几 GB 暴涨至 **512 GB – 4 TB**（多卡 GPU 节点主机内存更常达数 TB）；
- **TLB 硬件容量严重滞后**：受限于 L1 关键路径的单周期延迟与面积功耗约束，单个核心的 L1 D-TLB 长期停留在 **64–128 项**，统一 L2 STLB 也仅在 **1,024–2,048 项** 级别；
- **基础页大小几十年未变**：x86-64 默认基础页仍为 **4 KB**。

<div class="callout" markdown="1">
**核心工程洞察：地址翻译瓶颈的三大放大器**
1. **容量失配（TLB Reach 崩塌）**：传统 4 KB 页下，整个 L2 TLB 仅能覆盖几 MB 地址空间，面对数百 GB 的随机访存工作集（如图遍历、推荐系统 Embedding、大模型 KV-Cache），TLB 缺失率飙升。
2. **深度放大（2D 嵌套页表遍历）**：云计算虚拟化引入“客户机页表 $\times$ 宿主机嵌套页表”的二维遍历，单次 TLB 缺失最坏可触发 **24 次串行访存**。
3. **多核同步放大（TLB Shootdown 风暴）**：硬件不为 TLB 维护缓存一致性，任何涉及权限收紧或解映射的操作（`munmap`/`mprotect`/CoW/内存回收）都迫使 OS 触发全核 IPI 核间中断与全局屏障等待，开销随核数呈**超线性恶化**。
</div>

---

## 2. TLB 覆盖率（TLB Reach）精确量化：4 KB vs 2 MB vs 1 GB

衡量 TLB 抗压能力的核心硬件指标是 **TLB 覆盖范围（TLB Reach）**：

$$\text{TLB Reach} = N_{\text{entries}} \times \text{PageSize}$$

以典型现代服务器处理器核心（参考 Intel Skylake/Sapphire Rapids 与 AMD Zen 4 级别微架构）的 TLB 组织参数为例，考察其面对一个 **256 GB 活跃工作集**（例如百亿级节点图邻接矩阵，或大批量 LLM 长上下文推理的 KV-Cache 池）时的覆盖能力：

| 页大小（PageSize） | 典型 L1 D-TLB 项数 | L1 TLB Reach | 典型统一 L2 STLB 项数 | L2 TLB Reach | 对 **256 GB** 工作集的 L2 覆盖率 | 覆盖 256 GB 所需页表项（PTE）总内存 |
| :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **4 KB** | 64 entries | **256 KB** | 2,048 entries | **8 MB** | **0.00305%**（约 $\frac{1}{32,768}$） | $67{,}108{,}864 \times 8\text{ B} = \mathbf{512\text{ MB}}$ |
| **2 MB** | 32 entries | **64 MB** | 2,048 entries | **4 GB** | **1.56%**（约 $\frac{1}{64}$） | $131{,}072 \times 8\text{ B} = \mathbf{1\text{ MB}}$ |
| **1 GB** | 4–8 entries | **4 – 8 GB** | 16–32 entries | **16 – 32 GB** | **6.25% – 12.5%** | $256 \times 8\text{ B} = \mathbf{2\text{ KB}}$ |

从上表可以直接读出三个震撼的体系结构结论：

1. **4 KB 页在百 GB 随机负载下形同虚设**：L2 TLB 仅能覆盖 256 GB 工作集的 $0.003\%$！若应用以伪随机方式跨页访问（如 PageRank/BFS 图边遍历、哈希连接 Hash Join 或稀疏 Embedding 查找），几乎**每一次数据访存都会伴随着一次 L2 TLB 缺失**，处理器将把 $20\% \sim 50\%$ 的执行周期耗费在硬件页表遍历器（Page Table Walker）上。
2. **叶级页表本身挤占末级缓存（LLC）**：4 KB 页下仅叶级 PTE 数组就高达 **512 MB**，远超典型服务器单核可见的 L2/L3 缓存切片容量！这意味着即便硬件支持“在数据缓存中缓存页表项（Slide 37）”，大量 PTE 依然会被逐出 L3，迫使 Page Walk 真正穿透到主存 DRAM。
3. **2 MB / 1 GB 大页的三重收益**：
   - 将 L2 TLB Reach 瞬间放大 **$512\times$（2 MB）**乃至 **$2{,}048\times \sim 4{,}096\times$（1 GB）**；
   - 将页表自身占用从 **512 MB 骤降至 1 MB（2 MB 页）或 2 KB（1 GB 页）**，使得全部活跃页表项轻松常驻 L2/L3 缓存甚至 PWC 中；
   - 将 x86-64 页表遍历深度从 **4 级缩短至 3 级（2 MB）或 2 级（1 GB）**。

---

## 3. TLB 与 L1 缓存的并行耦合：VIPT 容量限制精确推导

处理器发出加载指令后，绝不希望把 TLB 查表延迟（1–2 周期）和 L1 缓存访问延迟（4 周期）串行相加。因此必须将两者**重叠并行执行**，这正是 **VIPT（Virtually Indexed, Physically Tagged）** 的核心设计动机。

![TLB 与 L1 缓存交互微架构图（Slide 23）：红圈精确标示了 Cache Index 在 PPN 与 Page Offset 交界处的位宽位置，展示 VIPT 无需等待地址翻译即可并行检索 L1 Cache Set，以及 PIPT 的延迟瓶颈与 VIVT 的同义词别名冲突](/assets/images/19_virtualmemory_s23.png)

### 3.1 无别名（Alias-Free）VIPT 的数学约束

设页大小为 $P = 2^p$ 字节（4 KB 页对应 $p = 12$），L1 缓存为 $W$ 路组相联、缓存行大小为 $B = 2^b$ 字节（典型 $B = 64\text{ B}, b = 6$），共有 $S = 2^s$ 个缓存组（Set），总容量为 $C = W \cdot S \cdot B$。

为了让 L1 缓存直接使用虚拟地址中的索引位（Index）与 TLB 并行寻址，同时**彻底杜绝同义词别名问题**（即不同虚拟地址 $\text{VA}_1 \ne \text{VA}_2$ 映射到同一物理页帧 $\text{PA}$ 时，绝不能落入不同的缓存组），必须保证 **Cache Index 的全部 $s$ 位都严格取自不随地址翻译改变的 Page Offset 中**（即图中红圈不向左越界侵入 PPN/VPN 区域）：

$$s + b \le p \iff 2^{s + b} \le 2^p \iff S \cdot B \le P \iff \frac{C}{W} \le P$$

即：**单路容量（Way Size）必须小于等于页大小（Page Size）！**

### 3.2 从公式看真实 CPU 的 L1D 演变

代入主流参数 $P = 4\text{ KB}, B = 64\text{ B}$：
- 单路最大容量 $= 4\text{ KB}$（即最多 $S = \frac{4096}{64} = 64$ 个组，$s = 6$ 位，与 $b = 6$ 位相加恰好等于 $p = 12$ 位页内偏移）；
- **8 路组相联 L1D**（Intel Sandy Bridge ~ Skylake、AMD Zen 2/3）：最大无别名 VIPT 容量恰好为 $8 \times 4\text{ KB} = \mathbf{32\text{ KB}}$；
- **为什么 Intel Ice Lake / Sapphire Rapids 将 L1D 扩容至 48 KB 时，必须把相联度从 8 路提升到 12 路？** 因为在 4 KB 页下单路仍被死锁在 4 KB，要保持无别名 VIPT，只能通过增加路数 $W = \frac{48\text{ KB}}{4\text{ KB}} = 12$ 路（并行比对 12 个 Tag 比较器）来换取容量增长！
- **为什么 Apple M 系列芯片（ARM64，OS 默认 16 KB 页）能轻松实现 128 KB 8 路 L1D？** 因为 $P = 16\text{ KB}$ 时，单路容量上限直接放宽 4 倍，$8 \times 16\text{ KB} = \mathbf{128\text{ KB}}$ 依然严格满足 $\frac{C}{W} \le P$！

---

## 4. 四级原生遍历 vs 24 次二维嵌套遍历：逐级推导与图解

### 4.1 原生 x86-64 四级基数树遍历路径（ASCII 微架构图解）

x86-64 将 48 位规范虚拟地址切分为 `9 + 9 + 9 + 9 + 12` 位。每张页表占 1 个 4 KB 物理页，含 $\frac{4096}{8} = 512 = 2^9$ 个 8 字节表项：

```text
48-bit Virtual Address (VA):
+----------+----------+----------+----------+--------------+
| VA[47:39]| VA[38:30]| VA[29:21]| VA[20:12]|  VA[11:0]    |
|  9 bits  |  9 bits  |  9 bits  |  9 bits  |   12 bits    |
| PGD idx  | PUD idx  | PMD idx  | PTE idx  | Page Offset  |
+----+-----+----+-----+----+-----+----+-----+------+-------+
     |          |          |          |            |
     v          |          |          |            |
[CR3]-->(1)PGD  |          |          |            |  (覆盖 512 GB/项)
         |      v          |          |            |
         +--->(2)PUD       |          |            |  (覆盖 1 GB/项)
                | [PS=1?]--+----------+------------+--> 1 GB 巨页终止 (2次访存)
                |          v          |            |
                +------->(3)PMD       |            |  (覆盖 2 MB/项)
                           | [PS=1?]--+------------+--> 2 MB 大页终止 (3次访存)
                           |          v            |
                           +------->(4)PTE         |  (覆盖 4 KB/项)
                                      |            |
                                      v            v
                                  [ PPN (36b) | Offset (12b) ] ==> (5) Data Access
```

- **串行依赖本质**：(1) $\to$ (2) $\to$ (3) $\to$ (4) 构成严格的数据依赖链（Pointer Chasing），硬件无法发出乱序并行预取；
- **PWC（Page Walk Cache）的截断作用**：因为单个 `PMD` 表项就覆盖 2 MB 空间（512 个 4 KB 页），PWC 只需极小容量（几十项）即可缓存热点 `PGD/PUD/PMD` 前缀映射，命中 `PMD` 级 PWC 时，页表遍历立即从 4 次缩短为仅读 `PTE` 的 **1 次访存**。

### 4.2 虚拟化环境下的二维嵌套页表遍历（2D Page Walk）精确推导

当程序运行在云虚拟机（Guest VM）中，且 CPU 开启硬件辅助嵌套页表（Intel EPT / AMD NPT）时，客户机页表本身存放在**客户机物理内存（gPA）**中。硬件页表遍历器每想读取客户机页表的一级表项，都必须先把该表项的 `gPA` 经过宿主机嵌套页表翻译成真实物理地址 `sPA`！

![虚拟机二维嵌套页表遍历（Slide 59）：完整标号展示了 1 至 24 次串行访存如何由 4 级客户机页表（gL4..gL1）与 4 级宿主机扩展页表（nL4..nL1）笛卡尔嵌套产生，红框标示 4 次客户机页表读取，虚线与图例展示 NTLB 与 PWC 的截断缓存机制](/assets/images/19_virtualmemory_s59.png)

设客户机页表深度为 $d_g$，宿主机嵌套页表深度为 $d_h$。我们来精确推导最坏情况（TLB、NTLB 与 PWC 全部缺失）下的总页表遍历访存次数 $M_{\text{2D}}(d_g, d_h)$：

1. **解析客户机第 $k$ 级页表（$k = d_g, d_g - 1, \dots, 1$）**：
   - 要定位第 $k$ 级客户机页表项的真实地址，需从 `EPTP` 出发完整走完 $d_h$ 级宿主机嵌套页表（$d_h$ 次访存），随后执行 **1 次访存** 读取该客户机页表项内容（获取下一级客户机页表的 `gPA`）。
   - 每一级客户机页表耗时 $(d_h + 1)$ 次访存，共 $d_g$ 级 $\implies d_g (d_h + 1)$ 次访存。
2. **解析最终数据页的 `gPA` $\to$ `sPA`**：
   - 读完 `gL1` 并拼接 `gVA[11:0]` 后，我们得到目标数据的客户机物理地址 `gPA`，此时还必须**再走完最后一遍 $d_h$ 级宿主机嵌套页表**才能拿到数据的真实物理地址 `sPA` 并填入 TLB（$d_h$ 次访存）。
3. **总页表遍历访存公式**：

$$M_{\text{2D}}(d_g, d_h) = d_g (d_h + 1) + d_h = d_g d_h + d_g + d_h = (d_g + 1)(d_h + 1) - 1$$

加上最后读取目标数据本身的 1 次访存，总访存次数恰好为 $(d_g + 1)(d_h + 1)$！

将不同分页层级与大页组合代入该通式，立刻得到云虚拟化调优的定量决策表：

| 客户机页大小（$d_g$） | 宿主机 EPT 页大小（$d_h$） | 最坏 2D 页表遍历访存次数 $M_{\text{2D}}$ | 含最终数据访存的总访存数 | 相对原生 4 KB（4 次）的放大倍数 |
| :---: | :---: | :---: | :---: | :---: |
| **4 KB**（$d_g=4$） | **4 KB**（$d_h=4$） | **$4 \times 5 + 4 = \mathbf{24}$** | 25 | **$6.0\times$** |
| **4 KB**（$d_g=4$） | **2 MB**（$d_h=3$） | $4 \times 4 + 3 = \mathbf{19}$ | 20 | $4.75\times$ |
| **2 MB**（$d_g=3$） | **4 KB**（$d_h=4$） | $3 \times 5 + 4 = \mathbf{19}$ | 20 | $4.75\times$ |
| **2 MB**（$d_g=3$） | **2 MB**（$d_h=3$） | $3 \times 4 + 3 = \mathbf{15}$ | 16 | $3.75\times$ |
| **1 GB**（$d_g=2$） | **1 GB**（$d_h=2$） | $2 \times 3 + 2 = \mathbf{8}$ | 9 | $2.0\times$ |
| **LA57 5 级 4 KB**（$d_g=5$） | **LA57 5 级 4 KB**（$d_h=5$） | $5 \times 6 + 5 = \mathbf{35}$ | 36 | **$8.75\times$** |

<div class="callout" markdown="1">
**云计算生产环境的黄金法则：宿主机与客户机必须协同启用大页**
观察上表：在默认 4 KB 嵌套分页下，一次全缺失 TLB Miss 会触发 **24 次串行内存访问**；若在 5 级分页（Intel LA57）上更会飙升至 **35 次**！正因如此，现代云厂商 Hypervisor（如 KVM + EPT）不仅为虚拟机物理内存池分配 **2 MB / 1 GB 宿主机大页**（降低 $d_h$ 并提升 EPT 缓存命中率），还会在硬件中增设 **Nested TLB（NTLB）** 直接缓存 `gPA -> sPA` 映射（Slide 59 虚线路径），将 5 轮重复的 `nL4..nL1` 查找折叠为单周期查找。
</div>

---

## 5. 多核 TLB Shootdown IPI 风暴：时间线追踪与超线性扩展瓶颈

### 5.1 为什么数据缓存由硬件保一致，TLB 却靠软件 Shootdown？

在 L10–L12 我们深入学习了 MESI 监听协议与目录协议：当 Core 0 写入某缓存行时，硬件自动向所有共享核发送 `Invalidate` 消息。为什么硬件架构师不为 TLB 实施同样的硬件一致性？对比两者的微架构约束即可一目了然：

| 对比维度 | 数据缓存（L1/L2/L3 Data Cache） | 软件一致性 TLB（x86 传统 OS Shootdown） | 硬件广播 TLB 失效（ARM `TLBI` / AMD `INVLPGB`） | GPU UVM / ATS 异构翻译 |
| :--- | :--- | :--- | :--- | :--- |
| **索引键（Lookup Key）** | **物理地址（PA）**（L2/L3 PIPT，L1 物理 Tag） | **虚拟地址 + ASID/PCID** | **虚拟地址 + ASID**（总线广播 VA 范围） | 设备虚拟地址（VA）+ PASID |
| **失效触发频率** | 极高（每几条指令即可能发生跨核共享写） | 相对较低（仅 `munmap`/`mprotect`/换页/CoW 触发） | 同左，但无需 OS 核间中断陷入 | 按页迁移/解除映射触发 |
| **一致性执行路径** | 纯硬件状态机（几十周期，零 OS 介入） | **软件协议 + 硬件 IPI 中断**（数千至数万周期） | 单条广播指令 + 硬件屏障（`DSB`/`TLBSYNC`），绕过远程核 OS 中断 | 主机 OS 协调 CPU Shootdown + GPU MMU 寄存器失效 + PCIe ATS Invalidate |
| **若做硬件监听的代价** | 缓存已有物理 Tag 阵列，监听开销可接受 | **需要按 PA 反向检索 VA-indexed TLB**（或为每条 PTE 维护反向映射 CAM），硬件面积与功耗代价极高 | 仅需在片上互连支持 VA 广播包，各核硬件直接查本地 TLB 并失效，无需反向 CAM | 需要高速一致性互连（如 NVLink-C2C / CXL.cache）支持 |

正是由于 **TLB 以虚拟地址索引、而缓存一致性以物理地址监听** 这一根本失配，历史上绝大多数 x86-64 多核系统选择了由操作系统在软件层通过 **TLB Shootdown** 维护翻译一致性。

### 5.2 IPI 风暴全流程微观解剖（结合 Slide 49 与 Slide 52）

当多线程进程在 Core 0 上调用 `munmap()` 释放内存或 `mprotect()` 将某页改为只读时，操作系统严格按以下 6 步推进，任何一个核心上残留的陈旧 TLB 表项都可能导致严重的安全漏洞（读到释放后重新分配给其他进程的敏感数据）或数据静默损坏：

![TLB Shootdown 第 4 步硬件状态图（Slide 49）：Core 0 持有主存中 PTE 的紫锁、向受影响核集合 {1, 2, ..., N} 广播红色 IPI 并率先失效本地 TLB 0，其余核心的 TLB 1..N 仍缓存陈旧映射待中断清理](/assets/images/19_virtualmemory_s49.png)

![TLB Shootdown 多核时间线（Slide 52）：清晰展示发起核的同步等待空洞（Wait）与所有被中断核心经历的两次流水线刷新（Flush Pipeline）和上下文切换开销](/assets/images/19_virtualmemory_s52.png)

下面用精确的 **ASCII 多核硬件时间线** 追踪一次 4 核系统上 `munmap` 触发的 TLB Shootdown：

```text
Time -------------------------------------------------------------------------------------------->

Core 0 (Initiator: munmap / mprotect):
[User]─>trap─>[Flush]─>[Save]─>[Lock PTE & Clear]─>[Scan mm_cpumask]─>[Write x2APIC ICR (IPIs)]
                                                                         |     |     |
       ┌─────────────────────────────────────────────────────────────────┘     |     |
       │        ┌──────────────────────────────────────────────────────────────┘     |
       │        │        ┌───────────────────────────────────────────────────────────┘
       v        │        │
[INVLPG local]──┼────────┼──>[======== SPIN-WAIT ON ACK COUNTER (BLOCKED!) ========]─>[Unlock PTE]─>[Restore]─>[Flush]─>[User]
                │        │                                     ^       ^        ^
Core 1 (Victim):│        │                                     |       |        |
[User Thread B]─┴─>IPI──>[Flush]─>[Save]─>[INVLPG]─>[LOCK DEC ack]─>[Restore]─>[Flush]─>[User]
                         │                                             |        |
Core 2 (Victim):         │                                             |        |
[User Thread C]──────────┴─>IPI──>[Flush]─>[Save]─>[INVLPG]─>[LOCK DEC ack]─>[Restore]─>[Flush]─>[User]
                                                                                |
Core 3 (Victim, currently in IRQ-disabled kernel critical section!):            |
[Kernel Spinlock (IRQs OFF)......]──>IPI arrives late──>[Flush]─>[Save]─>[INVLPG]─>[LOCK DEC ack]─>[Restore]─>[Flush]
                                                         |<--- Straggler Tail Latency --->|
```

### 5.3 为什么 TLB Shootdown 延迟随核数 $N$ 呈“超线性”恶化？

Baumann 等人在 SOSP '09 论文中指出：在 8 核及以上处理器上，单次 TLB Shootdown 延迟即可突破 **10,000 个时钟周期**，且核数越多性能跌落越剧烈。其背后的四重叠加物理根源如下：

1. **IPI 串行发射与跨 Socket 互连拥塞（$O(N)$ 起步）**：
   - 发起核需遍历 `mm_cpumask` 并向 APIC 中断控制器依次写入目标核 ID（即使使用集群广播模式，在跨 NUMA Socket 的多路服务器上，IPI 仍需穿越片间互连如 UPI/Infinity Fabric 排队投递）。
2. **确认计数器的缓存行乒乓风暴（Coherence Bounce, $O(N)$ 串行化）**：
   - 所有 $N - 1$ 个目标核在完成 `INVLPG` 后，通常通过原子操作递减共享同步变量（或写入同一共享状态页中的确认标志）来通知发起核。大量核心同时发起写请求（MESI `BusRdX` / Directory RFO），引发剧烈的**缓存一致性争用与目录排队**，原本并行的确认动作在最后一步被迫串行化。
3. **木桶效应与长尾极值统计（Straggler Tail Latency）**：
   - 发起核必须等待**全部 $N - 1$ 个核心都返回 Ack** 后才能解锁 PTE 并释放物理页。若某一远程核恰巧处于关中断的内核临界区（如持有自旋锁 `spin_lock_irqsave`），或正处于深度睡眠状态（C-state 唤醒需数十微秒），整个 Shootdown 延迟就被拉长到这 $N - 1$ 个随机变量的最大值：
     $$T_{\text{wait}}(N) = \max_{i \in \{1, \dots, N-1\}} T_i$$
   - 随着核心数 $N$ 增大，至少命中一个“关中断慢核”的概率迅速趋近于 1，导致延迟均值与 P99 尾部延迟剧烈抬升。
4. **全系统总浪费周期呈 $\Omega(N^2)$ 吞吐量崩塌**：
   - 单次 Shootdown 不仅让发起核停顿 $L(N)$ 周期，还打断了其余 $N - 1$ 个核心的乱序执行流水线（两次 Pipeline Flush、ROB 清空、内核上下文切换、破坏 L1I/BTB 分支预测与热数据缓存局部性）。若单次延迟 $L(N) \propto N$，且多线程并发触发 Shootdown，总计浪费的处理器核周期将高达 $N \cdot L(N) \sim \Omega(N^2)$！

<div class="callout" markdown="1">
**现代 OS 与处理器缓解 Shootdown 风暴的四大工程武器**
1. **批量化 Shootdown（Batched Invalidation）**：Linux 内核在 `munmap` 回收大段虚拟内存或页面回收（Page Reclaim）时，使用 `mmu_gather` 先修改一整批 PTE，最后只发起**一次** IPI 广播完成整批页面的失效（或超出阈值时直接执行一次全 TLB 刷新），将均摊开销降低 $10\times \sim 100\times$。
2. **精确追踪活跃核集合（`mm_cpumask` 与 Lazy TLB）**：避免向从未运行过该进程（或已切换至内核线程进入 Lazy TLB 模式）的核心盲目发送 IPI。
3. **使用 2 MB / 1 GB 大页**：同样释放 1 GB 内存，4 KB 页涉及 262,144 个 PTE，而 2 MB 页仅 512 个 PTE，既大幅减少页表锁竞争，又避免频繁的小范围解映射触发 Shootdown。
4. **硬件级跨核 TLB 广播指令**：ARMv8 的 `TLBI VMALLE1IS / VAE1IS`（Inner Shareable 广播）、AMD Zen 3+ 的 `INVLPGB` + `TLBSYNC` 以及 Intel 提出的 RAR（Remote Action Request），允许发起核直接通过片上互连硬件向远程核 MMU 发送失效消息，**彻底消除远程核的 OS 中断陷入、上下文保存与二次流水线刷新**。
</div>

---

## 6. 异构扩展：GPU 统一虚拟内存（UVM）与可重放缺页机制

结合 L05 所学的 GPU SM/Warp 执行模型，现代异构节点（如多核 CPU + 多卡 H100/B200 GPU）引入了**统一虚拟内存（Unified Virtual Memory, UVM）**，让 CPU 线程与 GPU Kernel 共享同一虚拟地址空间。这一抽象在硬件层面带来了与 CPU 截然不同的虚拟内存挑战：

1. **高并发 Warp 冲击下的 GPU TLB 设计**：
   - 单颗现代 GPU 同时驻留数万个活跃线程（上千个 Warp），若仅依赖 4 KB 页，GPU L1/L2 TLB 会在毫秒内彻底击穿。因此 GPU 驱动与硬件高度偏好 **64 KB / 2 MB 大页**，并在各 SM 内配置私有的 L1 TLB、在芯片全局配置大容量的共享 L2 TLB 与硬件多级页表遍历引擎。
2. **可重放缺页异常（Replayable Page Faulting）**：
   - CPU 上一个线程触发缺页时，OS 可将该线程上下文换出并调度另一线程；但 GPU 的寄存器文件与共享内存是静态切分给活跃 Thread Block 的，**无法廉价地执行传统 OS 式的上下文切换**！
   - 当某个 Warp 访存发生 GPU 缺页（目标页仍在 Host DRAM 中）时，GPU MMU 将缺页地址批量写入**硬件缺页缓冲区（Fault Buffer）**，挂起该 Warp 的访存事务，同时 SM 的 Warp 调度器在零切换开销下立刻调度其他就绪 Warp 继续执行以隐藏延迟。
   - 主机 CPU 收到缺页中断后，由 UVM 驱动锁定对应 Host 物理页、执行 CPU 侧 TLB Shootdown（防止 CPU 并发写入旧副本）、通过 PCIe/NVLink DMA 将一整块数据（通常以 64 KB ~ 2 MB 粒度预取以摊销传输延迟）迁移至 GPU HBM，随后更新 GPU 页表并通知 GPU 重放（Replay）先前挂起的访存请求。
3. **跨异构边界的访问抖动（Thrashing）陷阱**：
   - 若 CPU 与 GPU 反复交替读写同一个 4 KB/64 KB 统一内存页，系统将在 PCIe/NVLink 上陷入灾难性的“缺页 $\to$ 双向 TLB Shootdown $\to$ DMA 迁出 $\to$ 再次缺页”乒乓抖动。工程实践中，对于已知访问模式的高频共享张量，应结合 `cudaMemAdvise`（如设置 `SetReadMostly` 允许只读多副本共存，或 `SetPreferredLocation` 固定主存位置并启用直接跨互联零拷贝访问）与 `cudaMemPrefetchAsync` 显式异步预取。

---

## 7. 深度推导与架构自测思考题

{% details 自测题 1：256 GB 工作集的 TLB Reach 与地址翻译 CPI 开销估算 %}
**题目**：某图计算引擎在单核 CPU 上对一个 **256 GB** 的图数据结构执行完全均匀随机访存。假设该核心拥有统一 L2 TLB（支持 2,048 条 4 KB 项，或 2,048 条 2 MB 项，或 32 条 1 GB 项）。假设每次 L2 TLB 缺失平均触发 **60 周期**的页表遍历开销（假设上层 PWC 命中部分级别，但末级 PTE 经常未命中 L3 缓存而访问 DRAM），且该程序在 TLB 全部命中时的基础 CPI（不含 TLB 缺失）为 1.5，平均每 4 条指令包含 1 条数据访存指令（Load/Store）。
1. 分别计算采用 **4 KB**、**2 MB**、**1 GB** 页面时的 L2 TLB Reach 与稳态随机访存下的理论 L2 TLB 缺失率；
2. 估算采用 4 KB 页与 1 GB 页时的有效 CPI，以及切换到 1 GB 巨页带来的理论加速比。

**完整解答**：
1. **TLB Reach 与稳态随机缺失率计算**：
   在均匀随机访存下，TLB 命中率近似等于 $\min\left(1, \frac{\text{TLB Reach}}{\text{Working Set}}\right)$，缺失率为 $1 - \text{Hit Rate}$：
   - **4 KB 页**：
     $$\text{Reach}_{4\text{KB}} = 2048 \times 4\text{ KB} = 8\text{ MB} = \frac{8}{256 \times 1024}\text{ WS} \approx 0.00305\%$$
     $$\text{MissRate}_{4\text{KB}} \approx 1 - 0.0000305 \approx 99.997\%$$
   - **2 MB 页**：
     $$\text{Reach}_{2\text{MB}} = 2048 \times 2\text{ MB} = 4\text{ GB} = \frac{4}{256}\text{ WS} = 1.5625\%$$
     $$\text{MissRate}_{2\text{MB}} \approx 98.44\%$$
     （注意：虽然 2 MB 页对 256 GB 均匀随机访问的 L2 缺失率仍高，但页表总大小从 512 MB 骤降至 **1 MB**，末级 PMD 几乎 100% 常驻 L2/L3 缓存，单次 Page Walk 惩罚会从 60 周期骤降至 ~15 周期！）
   - **1 GB 页**：
     $$\text{Reach}_{1\text{GB}} = 32 \times 1\text{ GB} = 32\text{ GB} = \frac{32}{256}\text{ WS} = 12.5\%$$
     $$\text{MissRate}_{1\text{GB}} = 1 - 0.125 = 87.5\%$$
     （进一步，1 GB 页总页表仅 2 KB，完全常驻 L1/PWC，实际页表遍历惩罚远低于 4 KB 页；若仅按题目固定 60 周期保守计算，见下步。）

2. **有效 CPI 与加速比估算**：
   每条指令平均发起 $f_{\text{mem}} = \frac{1}{4} = 0.25$ 次访存，有效 CPI 为：
   $$\text{CPI}_{\text{eff}} = \text{CPI}_{\text{base}} + f_{\text{mem}} \times \text{MissRate} \times \text{Penalty}_{\text{walk}}$$
   - **4 KB 页**（$\text{Penalty} = 60$ 周期）：
     $$\text{CPI}_{4\text{KB}} = 1.5 + 0.25 \times 0.99997 \times 60 \approx 1.5 + 15.0 = \mathbf{16.5}$$
     可见地址翻译开销占据了总执行时间的 $\frac{15.0}{16.5} \approx \mathbf{90.9\%}$！
   - **1 GB 页**：
     - 若保守沿用相同 60 周期惩罚：$\text{CPI}_{1\text{GB, const}} = 1.5 + 0.25 \times 0.875 \times 60 = 14.625$（仅靠命中率提升约 $1.13\times$）；
     - 若计入 1 GB 页将遍历深度减半且 2 KB 页表 100% 命中 L1/PWC 缓存（使 $\text{Penalty}_{\text{walk}}$ 降至约 8 周期）：
       $$\text{CPI}_{1\text{GB, real}} = 1.5 + 0.25 \times 0.875 \times 8 = \mathbf{3.25}$$
     - 实际工程加速比高达 $\frac{16.5}{3.25} \approx \mathbf{5.08\times}$！这揭示了一个关键直觉：大页的收益不仅来自提高 TLB 命中率，更来自**压缩页表体积使其常驻高速缓存、大幅降低单次 TLB 缺失的遍历惩罚**。
{% enddetails %}

{% details 自测题 2：VIPT L1 缓存约束与虚拟化 2D 页表遍历加速计算 %}
**题目**：
1. 某架构师希望在 **4 KB 基础页**、**64 B 缓存行**的处理器上设计一款 **64 KB** 的无别名 VIPT L1 数据缓存，最小需要多少路组相联？其物理地址的 `Index` 和 `Block Offset` 分别占用哪几位？
2. 某云主机运行在 x86-64 硬件嵌套分页（4 级客户机页表 + 4 级宿主机 EPT）下。现在运维团队仅在**宿主机侧**启用了 2 MB 大页（$d_h = 3$），而客户机内部仍使用 4 KB 页（$d_g = 4$）。
   - (a) 最坏情况下（PWC 与 NTLB 均未命中），一次 TLB 缺失触发多少次页表遍历访存？
   - (b) 若硬件 NTLB 命中了客户机页表前两级（`gL4`、`gL3`）对应的 `gPA -> sPA` 映射，但其余各级均未命中，共节省了多少次访存？

**完整解答**：
1. **64 KB 无别名 VIPT L1D 设计**：
   - 无别名约束要求 $\frac{C}{W} \le P$，代入 $C = 64\text{ KB}, P = 4\text{ KB}$：
     $$W \ge \frac{64\text{ KB}}{4\text{ KB}} = \mathbf{16\text{ 路组相联（16-way）}}$$
   - 此时组数 $S = \frac{4\text{ KB}}{64\text{ B}} = 64 = 2^6$：
     - `Block Offset`（含字节偏移）：bits `[5:0]`（6 位）；
     - `Cache Index`：bits `[11:6]`（6 位）；
     - 两者合计占 bits `[11:0]`，完全落在 4 KB 页的 12 位 Page Offset 内，绝对无别名！

2. **2D 嵌套页表遍历与 NTLB 截断计算**：
   - (a) 代入 2D 遍历通式 $M_{\text{2D}}(d_g, d_h) = d_g (d_h + 1) + d_h$，这里 $d_g = 4, d_h = 3$：
     $$M_{\text{2D}}(4, 3) = 4 \times (3 + 1) + 3 = \mathbf{19\text{ 次访存}}$$
     （相比双 4 KB 的 24 次减少了 5 次：4 个客户机页表层级各省 1 次，加上最终数据 `gPA` 翻译省 1 次。）
   - (b) NTLB 缓存的是 `gPA -> sPA` 的宿主机嵌套翻译结果。每次命中 NTLB 时，可直接跳过整个 $d_h = 3$ 级的宿主机 EPT 遍历（但仍需执行 1 次访存读取客户机页表项本身）。
     因此，`gL4` 和 `gL3` 两次命中 NTLB 共节省：
     $$2 \times d_h = 2 \times 3 = \mathbf{6\text{ 次访存}}$$
     剩余页表遍历访存次数降为 $19 - 6 = \mathbf{13\text{ 次}}$。
{% enddetails %}

{% details 自测题 3：64 核服务器上的 TLB Shootdown 吞吐量坍塌与批量化优化 %}
**题目**：某高并发内存分配器在 **64 核**（3.0 GHz）服务器上运行一个 64 线程的共享地址空间服务。每当线程归还空闲块时都会调用 `munmap()` 触发一次全进程 TLB Shootdown。实测在 64 核规模下，单次 TLB Shootdown 的端到端延迟为 $L = 30{,}000$ 时钟周期（10 $\mu\text{s}$），其中发起核阻塞整个 30,000 周期，其余 63 个远程核平均每个核在 IPI 中断处理、流水线刷新与上下文切换上消耗 4,000 周期。
1. 若整个进程每秒触发 $R = 20{,}000$ 次独立的 TLB Shootdown（平均每核每秒仅约 312 次），计算系统**总可用 CPU 算力中有多少百分比被 TLB Shootdown 吞噬**？
2. 若在分配器中引入延迟回收队列，将每 **32 次** `munmap` 合并为 **1 次批量 TLB Shootdown**（假设批量失效使每核 `INVLPG` 额外增加 500 周期，端到端延迟变为 30,500 周期、远程核单次开销变为 4,500 周期），新的 CPU 算力损耗占比降至多少？

**完整解答**：
1. **独立 Shootdown 下的总算力损耗**：
   - 单次 Shootdown 消耗的全系统核周期数（Core-Cycles）：
     $$C_{\text{shoot}} = 30{,}000 + 63 \times 4{,}000 = 30{,}000 + 252{,}000 = \mathbf{282{,}000\text{ core-cycles}}$$
   - 每秒 Shootdown 消耗的总核周期数：
     $$C_{\text{total/sec}} = 20{,}000 \times 282{,}000 = 5.64 \times 10^9\text{ core-cycles/s}$$
   - 64 核 @ 3.0 GHz 服务器每秒提供的总理论算力为：
     $$C_{\text{cap}} = 64 \times 3.0 \times 10^9 = 192 \times 10^9\text{ core-cycles/s}$$
   - （注意：更严重的是发起核的串行阻塞瓶颈！若 `mmap_lock` 或页表锁串行化 Shootdown，单次耗时 $10\ \mu\text{s}$ 时，全机每秒最多仅能串行完成 $\frac{1}{10\ \mu\text{s}} = 100{,}000$ 次 Shootdown；20,000 次/秒意味着锁争用排队下全机已消耗 $\frac{5.64}{192} \approx \mathbf{2.94\%}$ 的纯中断/等待核周期，且若计入每次被中断后 L1/L2 热数据被驱逐带来的间接缓存缺失惩罚，实际吞吐损失往往达到 $10\% \sim 20\%$ 以上；而当频率升至 100,000 次/秒时，仅 `mmap_lock` 串行化就会让整个 64 核系统彻底锁死在内核态！）

2. **32 倍批量化 Shootdown 后的算力损耗**：
   - 每秒 Shootdown 触发频率降至 $R' = \frac{20{,}000}{32} = 625\text{ 次/秒}$；
   - 单次批量 Shootdown 消耗的全系统核周期数：
     $$C'_{\text{shoot}} = 30{,}500 + 63 \times 4{,}500 = 30{,}500 + 283{,}500 = \mathbf{314{,}000\text{ core-cycles}}$$
   - 每秒总消耗降至：
     $$C'_{\text{total/sec}} = 625 \times 314{,}000 = 1.9625 \times 10^8\text{ core-cycles/s}$$
   - 占全机理论算力比例骤降至：
     $$\frac{1.9625 \times 10^8}{192 \times 10^9} \approx \mathbf{0.102\%}$$
   - **结论**：将 32 次页面解映射合并为 1 次批量 Shootdown，直接把全机 Shootdown 开销压缩了 **$\approx 28.7\times$**，同时将内核页表锁持有时间缩减超过 30 倍。这正是 `jemalloc`/`tcmalloc` 等高性能多线程内存分配器极力避免频繁向 OS 归还零散 4 KB 页面的根本原因。
{% enddetails %}
