在现代多核处理器存储栈中，**缓存一致性（Cache Coherence）**是连接“单核私有高速缓存（L1/L2）”与“多线程单一共享地址空间抽象”的核心硬件契约。本精学指南从硬件状态机、总线仲裁微架构与流量定量建模三个维度，系统拆解监听式一致性协议（Write-Through、MSI、MESI、MESIF、MOESI 与 Dragon）的演进动因、严格数学边界以及伪共享与多级包含性的工程根因。

---

## 系统定位与形式化根基：从“模糊直觉”到 SWMR 不变量

在多核体系结构中，程序员看到的是扁平的单一共享虚拟/物理地址空间，但物理硬件将同一地址的数据同时复制到了主存（DRAM）和各个核心的私有写回缓存（L1/L2）中。一旦缺乏硬件协同，不同核会长期持有同一地址的冲突版本，且**软件互斥锁无法修复该问题**——锁只能串行化临界区指令执行，无法自动失效另一核私有缓存里的陈旧副本。

<div class="callout" markdown="1">
<strong>架构边界辨析：缓存一致性（Coherence）vs. 内存一致性模型（Memory Consistency）</strong>

- **缓存一致性（Coherence）**仅规范**单一内存地址 $X$** 上的读写可见性与全局写序（Per-Location Serial Order）；
- **内存一致性模型（Consistency）**规范**多个不同内存地址 $(X, Y)$** 之间的跨核操作重排与可见性约束（例如 Sequential Consistency、x86-TSO、ARM Weak Ordering）。

一致性是内存模型的基石，但满足缓存一致性本身并不自动意味着顺序一致性（SC）。
</div>

### 三条等价性质与两大硬件不变量的逻辑推导

讲义给出了缓存一致性的三条等价判定条件：（1）单核程序序（Program Order）；（2）写传播（Write Propagation）；（3）写串行化（Write Serialization）。硬件设计师无法直接把“逻辑时间线存在性”综合成硅片电路，而是将时间切分为离散的**逻辑纪元（Epoch）**，通过强制维护两条硬件不变量来构造性地保证上述三条性质：

1. **单写多读不变量（SWMR, Single-Writer Multiple-Reader Invariant）**：对任意缓存行地址 $A$，在任意逻辑纪元 $e$ 内，系统内所有缓存对该行的权限配置只允许处于以下两种互斥集合之一：
   $$\text{Writers}(A, e) = \{P_i\},\; \text{Readers}(A, e) = \emptyset \qquad \text{或} \qquad \text{Writers}(A, e) = \emptyset,\; \text{Readers}(A, e) \subseteq \{P_0, \dots, P_{N-1}\}$$
2. **数据值不变量（Data-Value Invariant）**：记 $V(A, e)$ 为纪元 $e$ 起始时刻地址 $A$ 的逻辑数据值，则对任意纪元 $e \ge 1$：
   $$V(A, e) = V_{\text{final}}(A, e-1)$$
   即每个新纪元读到的值必须严格等于上一个写者纪元结束时留下的最终值（由脏行 `flush` 或缓存直传保证）。

**推论（为何两条不变量蕴含写传播与写串行化）**：
- **写传播**：任何新读者要进入新的读纪元，必须打破旧写者的独占纪元，由数据值不变量保证其必获得最新写入值；
- **写串行化**：由于写者纪元在总线上彼此严格互斥且按总线仲裁顺序全序排列，每个写者纪元内部的所有连续本地写操作均来自单一处理器 $P_i$，且对外部核心仅在纪元切换时以原子快照暴露，从而所有核心对地址 $A$ 观察到唯一的全局写顺序。

---

## 监听总线架构与硬件仲裁机制

监听协议（Snooping Coherence）的物理前提是**全序广播互连（Totally Ordered Broadcast Interconnect）**：所有缓存控制器挂载在同一共享总线（或逻辑全序环形互连）上，总线仲裁器（Bus Arbiter）在每个事务周期仅授予一个缓存控制器总线使用权，这一仲裁点天然充当了全系统的**全局串行化点（Serialization Point）**。

```text
+-------------------+      +-------------------+      +-------------------+
|      Core P0      |      |      Core P1      |      |      Core P2      |
|  [PrRd / PrWr]    |      |  [PrRd / PrWr]    |      |  [PrRd / PrWr]    |
+---------+---------+      +---------+---------+      +---------+---------+
          |                          |                          |
+---------v---------+      +---------v---------+      +---------v---------+
| L1$ (Write-Back)  |      | L1$ (Write-Back)  |      | L1$ (Write-Back)  |
+---------+---------+      +---------+---------+      +---------+---------+
          | (Inclusion: in_L1 / mod_stale)                      |
+---------v---------+      +---------v---------+      +---------v---------+
| L2$ Controller    |      | L2$ Controller    |      | L2$ Controller    |
| [CPU Tag|SnoopTag]|      | [CPU Tag|SnoopTag]|      | [CPU Tag|SnoopTag]|
+---------+---------+      +---------+---------+      +---------+---------+
          |  ^                       |  ^                       |  ^
==========+==+=======================+==+=======================+==+========
  Address / Command Bus  (BusRd, BusRdX, Flush)  <--- [ Bus Arbiter ]
  Data Bus               (64-Byte Cache Line)         (Global Serialization)
  Wired-OR Shared Line   (S-line: 1 if any other cache holds line, else 0)
==========+=======================================================+=========
          |                                                       |
          +-----------------> [ Memory Controller / DRAM ] <------+
```

### 双端响应控制器与写直达基线

每个缓存控制器必须并发响应**处理器侧（Processor Side）**与**总线侧（Bus Side）**两个方向的事件（实际微架构通常采用双端口标签阵列或复制一份 Snoop Tag 以避免监听查询阻塞 CPU 流水线）。

作为最简基线，写直达失效协议（Write-Through Invalidation，假定写不分配）仅需 2 个状态（`I`、`V`）：

![写直达失效协议状态转换图：仅含有效态 V 与无效态 I，展示本地写直达广播 BusWr 如何即时失效远端副本](/assets/images/10_cachecoherence_s23.png)

写直达协议之所以被现代高性能多核处理器淘汰，是因为**每次 `PrWr` 都必须穿越总线写入 DRAM**。若一个核心在循环中对局部变量累加 $10^6$ 次，写直达会产生 $10^6$ 次总线与主存写事务；而写回缓存一旦获得该行独占权，可将这 $10^6$ 次写入全部吸收在 L1 内部，仅消耗极少的初始获取与最终写回带宽。

---

## MSI 与 MESI 完整状态机：处理器侧与总线侧权威转移矩阵

为了在写回缓存上严格维持 SWMR 与数据值不变量，所有缓存控制器必须独立运行确定性有限状态机（FSM）。下面给出工程参考级的 **MSI** 与 **MESI（Illinois）** 完整双侧状态转移表（含容量替换 `Evict` 事件，记号为 `动作 → 次态`）。

### 1. MSI 协议权威状态转移表（3 态：`I`, `S`, `M`）

| 当前状态 | 处理器侧 `PrRd` | 处理器侧 `PrWr` | 本地替换 `Evict` | 总线侧监听 `BusRd` | 总线侧监听 `BusRdX` |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **I (Invalid)** | 发 `BusRd` $\rightarrow$ **S**<br>*(由 M 核或 DRAM 供数)* | 发 `BusRdX` $\rightarrow$ **M**<br>*(读入行后本地修改)* | 无动作 $\rightarrow$ **I** | `--` $\rightarrow$ **I** | `--` $\rightarrow$ **I** |
| **S (Shared)** | 命中 `--` $\rightarrow$ **S** | 发 `BusRdX` $\rightarrow$ **M**<br>*(须广播以失效他核 S)* | 静默丢弃 `--` $\rightarrow$ **I** | `--` $\rightarrow$ **S** | 失效本地行 `--` $\rightarrow$ **I** |
| **M (Modified)** | 命中 `--` $\rightarrow$ **M** | 命中 `--` $\rightarrow$ **M**<br>*(零总线流量！)* | 发 `Flush` 写回主存 $\rightarrow$ **I** | 发 `Flush` 供数并写回主存 $\rightarrow$ **S** | 发 `Flush` 供数/写回并失效 $\rightarrow$ **I** |

### 2. MESI（Illinois）协议权威状态转移表（4 态：`I`, `S`, `E`, `M`）

MESI 借助物理总线上的**线或共享信号线（Wired-OR `S-line`）**，在 `BusRd` 事务期间即时探测系统中是否还有其他缓存持有该行副本：

| 当前状态 | 处理器侧 `PrRd` | 处理器侧 `PrWr` | 本地替换 `Evict` | 总线侧监听 `BusRd` | 总线侧监听 `BusRdX` |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **I (Invalid)** | 发 `BusRd`：<br>• `S-line=0` $\rightarrow$ **E**<br>• `S-line=1` $\rightarrow$ **S** | 发 `BusRdX` $\rightarrow$ **M** | 无动作 $\rightarrow$ **I** | `--` $\rightarrow$ **I** | `--` $\rightarrow$ **I** |
| **E (Exclusive)** | 命中 `--` $\rightarrow$ **E** | **静默升级 `--` $\rightarrow$ M**<br>*(零总线事务！)* | 静默丢弃 `--` $\rightarrow$ **I**<br>*(洁净无需写回)* | 拉高 `S-line=1`<br>*(Illinois: 可直传供数)* $\rightarrow$ **S** | 失效本地行 `--` $\rightarrow$ **I** |
| **S (Shared)** | 命中 `--` $\rightarrow$ **S** | 发 `BusRdX` *(或 `BusUpgr`)* $\rightarrow$ **M** | 静默丢弃 `--` $\rightarrow$ **I** | 拉高 `S-line=1` `--` $\rightarrow$ **S** | 失效本地行 `--` $\rightarrow$ **I** |
| **M (Modified)** | 命中 `--` $\rightarrow$ **M** | 命中 `--` $\rightarrow$ **M** | 发 `Flush` 写回主存 $\rightarrow$ **I** | 拉高 `S-line=1`，发 `Flush` 写回主存并供数 $\rightarrow$ **S** | 发 `Flush` 写回/供数并失效 $\rightarrow$ **I** |

> 工程优化注记：在真实总线上，当处于 `S` 态的缓存执行 `PrWr` 时，由于其本地已经拥有最新的 64 B 数据，许多微架构会发射仅包含地址与命令、无需重传 64 B 数据的 **`BusUpgr`（Bus Upgrade）** 事务替代完整的 `BusRdX`，以进一步节省数据总线带宽。

### 交互式状态机对比实验

点击下方不同事务模式，观察 MSI、MESI 与跨核目录协议在总线消息、状态跃迁与互连流量上的直接差异：

<div data-widget="cmu418-coherence-fsm"></div>

---

## 数学定量推导：MESI 的 `E` 态与 MOESI 的 `O` 态究竟省下了多少流量？

工业界之所以不满足于 3 态 MSI 而不断演进到 4 态 MESI 与 5 态 MESIF/MOESI，背后是精确的访存流量与 DRAM 写回带宽账本。下面给出两项核心定理的严谨定量推导。

### 定理 1：MESI 的 `E` 态在私有读-改-写（RMW）负载下将一致性总线事务精准减半

考虑线程对 $N$ 条彼此独立的缓存行依次执行经典的**冷启动读-改-写序列**（例如遍历私有数组执行 `a[i] += 1`、栈帧变量读取并更新，或无竞争对象修改）：每条缓存行初始状态均为 `I`，访问模式为 `PrRd(X) -> PrWr(X)`。

1. **在 MSI 协议下**：
   - `PrRd(X)` 必然发出 1 次 `BusRd`（`I → S`）；
   - 紧随其后的 `PrWr(X)` 因处于 `S` 态无法判断是否存在其他副本，必须再发出 1 次 `BusRdX`（`S → M`）；
   - 总总线一致性事务数为：
     $$T_{\text{MSI}} = 2N$$
2. **在 MESI 协议下**：
   - 设某条缓存行被读取时，恰好已被其他核心缓存的概率（共享率）为 $p_{\text{shared}} \in [0, 1]$；
   - 若无他核共享（概率 $1 - p_{\text{shared}}$）：`PrRd(X)` 发出 1 次 `BusRd`，检测到 `S-line = 0` 直接进入 **`E` 态**；随后 `PrWr(X)` 静默完成 `E → M`，**总线事务数为 0**，合计仅 **1 次**总线事务；
   - 若有他核共享（概率 $p_{\text{shared}}$）：`PrRd(X)` 发出 1 次 `BusRd` 进入 `S` 态，随后 `PrWr(X)` 发出 1 次 `BusRdX`（或 `BusUpgr`），合计 **2 次**总线事务；
   - 总期望总线一致性事务数为：
     $$T_{\text{MESI}} = (1 - p_{\text{shared}}) \cdot N + p_{\text{shared}} \cdot 2N = (1 + p_{\text{shared}}) N$$
3. **相对流量缩减比例**：
   $$\text{Traffic Reduction} = \frac{T_{\text{MSI}} - T_{\text{MESI}}}{T_{\text{MSI}}} = \frac{1 - p_{\text{shared}}}{2}$$

对于完全私有的读-改-写数据（$p_{\text{shared}} = 0$，实际单线程与线程私有栈/堆数据占比极高）：
$$\frac{T_{\text{MESI}}}{T_{\text{MSI}}} = \frac{1}{2} \quad \Longrightarrow \quad \text{总线一致性事务数与全核 Snoop Tag 探测次数精确减少 } \mathbf{50\%}\text{！}$$

### 定理 2：MOESI 的 `O` 态如何在“脏写-共享读”循环中消除 $O(R)$ 次冗余 DRAM 写回

考虑并行计算中极其高频的**单写多读迭代共享（Dirty-Read Sharing）**模式（例如同步屏障标志、迭代式 stencil 边界行、生产者-消费者共享队列）：在 $R$ 个连续迭代轮次中，每轮发生：
$$\text{Round } r \in \{1, \dots, R\}:\quad P_0 \text{ 写入 } X \;\longrightarrow\; P_1, \dots, P_k \text{ 依次读取 } X$$
最后在第 $R$ 轮结束后，缓存行因容量替换写回主存。记缓存行大小为 $L = 64\text{ B}$。

1. **在 MESI 协议下**：
   - 每轮 $P_0$ 写入 $X$ 后，$P_0$ 持有 `M` 态；
   - 紧接着 $P_1$ 发起 `BusRd(X)`，MESI 要求 $P_0$ 必须将脏行 `Flush` **写入 DRAM 主存**，然后 $P_0$ 降级为 `S` 态（$P_1$ 也进入 `S` 态；随后的 $P_2, \dots, P_k$ 从主存或缓存直传进入 `S` 态）；
   - 下一轮 $P_0$ 立即再次覆写 $X$（`BusRdX` 使刚才写回 DRAM 的数据瞬间作废！）；
   - 在 $R$ 轮迭代内，触发的 DRAM 整行写回次数与写回带宽消耗为：
     $$W_{\text{DRAM}}^{\text{MESI}} = R \text{ 次写回} \quad (\text{消耗 } 64R\text{ 字节 DRAM 写带宽})$$
2. **在 MOESI 协议下**：
   - 第 $r$ 轮 $P_0$ 持有 `M` 态后，当 $P_1$ 发起 `BusRd(X)` 时，$P_0$ 通过片上互连**缓存直传（Cache-to-Cache Transfer）**把脏数据送给 $P_1$，自身状态由 **`M → O`（Owned，脏且共享）**，$P_1$ 进入 `S` 态，**完全不访问 DRAM**；
   - 同轮后续的 $P_2, \dots, P_k$ 发起 `BusRd(X)` 时，仍由唯一的 `O` 态持有者 $P_0$ 直接片上转发，同样零 DRAM 写回；
   - 下一轮 $P_0$ 再次写入 $X$ 时，只需失效其他核的 `S` 副本并由 `O → M`（无需先读回主存，也从未向 DRAM 刷写过旧版本）；
   - 仅当 $R$ 轮全部结束、最终的 `M` 或 `O` 持有者被容量替换驱逐时，才执行**最多 1 次** DRAM 写回：
     $$W_{\text{DRAM}}^{\text{MOESI}} \le 1 \text{ 次写回} \quad (\text{节省 } R - 1 \text{ 次冗余 DRAM 写回，降幅达 } R\times\text{！})$$

<div class="callout" markdown="1">
<strong>工业界五态协议分工：Intel MESIF vs. AMD MOESI</strong>

- **MESIF（Intel）**解决的是**洁净共享行的转发仲裁问题**：多核共享洁净行时指定唯一 `F`（Forward）态负责响应读缺失，避免多个 `S` 核竞相抢答或被迫回退读慢速 DRAM；
- **MOESI（AMD Opteron / EPYC）**解决的是**脏行跨核共享时的冗余 DRAM 写回问题**：允许脏数据在多个核之间以 `O + S` 组合流转，直到真正被驱逐出片上缓存才落盘 DRAM；
- 两者权限强弱统一服从偏序关系：$M > E > O > F > S > I$（权限越强，意味着越少的写前总线握手或越高的供数责任）。
</div>

---

## Write-Invalidate 与 Write-Update 的定量权衡（Dragon 协议与访存模式建模）

除了基于失效的协议家族，体系结构史上还发展出以 **Dragon 写回更新协议** 为代表的**基于更新（Write-Update）**路线：写者不失效其他核的副本，而是将修改后的字（Word）通过 `BusUpd` 广播给所有共享者就地更新。

![Dragon 写回更新协议核心结构：通过 E、SC、SM、M 四态与 BusUpd 广播维持共享副本实时有效，省去 Invalid 状态](/assets/images/10_cachecoherence_s57.png)

### Dragon 协议状态机速查表（4 态，无 `I` 态）

| 状态 | 含义与主存一致性 | 本地 `PrWr` 行为 | 监听 `BusRd` | 监听 `BusUpd` |
| :---: | :--- | :--- | :--- | :--- |
| **E** | 独占洁净（主存最新） | `--` $\rightarrow$ **M** | `--` $\rightarrow$ **SC** | *(不可能出现)* |
| **M** | 独占脏行（主存过时，Owner） | `--` $\rightarrow$ **M** | `Flush` $\rightarrow$ **SM** | *(不可能出现)* |
| **SC** | 共享洁净（主存**可能**最新：无他核 SM 时最新） | 发 `BusUpd`：`S=0` $\rightarrow$ **M**；`S=1` $\rightarrow$ **SM** | `--` $\rightarrow$ **SC** | 更新本地行 $\rightarrow$ **SC** |
| **SM** | 共享已修改（主存过时，**唯一 Owner**） | 发 `BusUpd`：`S=0` $\rightarrow$ **M**；`S=1` $\rightarrow$ **SM** | `Flush` $\rightarrow$ **SM** | 更新本地行 $\rightarrow$ **SC** *(交出 Owner 权)* |

> 思考：为何 Dragon 协议无需 `I` 态？因为任何远端写操作都通过 `BusUpd` 就地刷新所有共享副本，**已驻留的缓存行永远不会过期失效**，唯一离开缓存的方式是容量/冲突替换（若替换时为 `M` 或 `SM`，须先写回 DRAM）。

### 两种典型并行访存模式下的定量边界分析

为什么在 Culler/Singh/Gupta 的实证中，Write-Update 显著降低了缓存缺失率，却最终在 Intel 与 AMD 商用 CPU 竞争中全面败给 Write-Invalidate？我们可以通过两个基准模式的流量公式精确证明。

#### 模式 A：生产者-消费者模式（1 写者对 $k$ 读者，连续写 $w$ 次后被读取）

设单条缓存行大小 $L = 64\text{ B}$，单次写操作修改字宽 $b = 4\text{ B}$ 或 $8\text{ B}$，控制/地址头开销为 $c$ 字节（典型 $c \approx 8\text{ B}$）：

- **Write-Invalidate 总线流量**：
  写者首次写入发送 1 次失效请求（$c$ 字节），随后连续 $w - 1$ 次写入全部为本地 `M` 态命中（0 流量）；之后 $k$ 个消费者各发生 1 次读缺失（若支持总线合并/广播供数则仅 1 次整行传输，若逐个缺失则为 $k$ 次，记作 $\alpha \in [1, k]$ 次整行传输）：
  $$B_{\text{Inv}} = c + \alpha (c + L)$$
- **Write-Update 总线流量**：
  写者的**每一次**写入都必须广播一次 `BusUpd`，每次消耗 $(c + b)$ 字节；消费者后续读取全部本地命中（0 流量）：
  $$B_{\text{Upd}} = w \cdot (c + b)$$
- **临界写突发次数阈值 $w^*$**（令 $B_{\text{Upd}} = B_{\text{Inv}}$）：
  $$w^* = \frac{c + \alpha (c + L)}{c + b}$$
  代入 $L = 64\text{ B}, b = 8\text{ B}, c = 8\text{ B}$：
  - 若每次仅 1 个消费者读（$\alpha = 1$）：$w^* = \frac{8 + 72}{16} = \mathbf{5}$ 次写入！只要写者在消费者来读之前对同一缓存行连续写入超过 5 次（例如初始化一个包含 16 个 `int` 的结构体，或者循环累加局部数组），**Write-Update 的总线流量就会反超 Write-Invalidate**！
  - 更致命的是，在支持广播共享监听的总线上，即使 $k$ 很大，多次写回合并（Write Combining）在 Invalidate 下天然免费发生，而 Update 却被迫把每次中间写入都暴露到总线上。

#### 模式 B：迁移型数据模式（Migratory Data，如受互斥锁保护的共享队列/任务对象）

访问序列为：`P0: LD X; ST X` $\rightarrow$ `P1: LD X; ST X` $\rightarrow$ `P2: LD X; ST X` $\rightarrow \dots \rightarrow$ `P_{m-1}: LD X; ST X`（每个核获得锁后读改写对象，随后移交下一核，自己很久不再访问该对象）：

- **在 Write-Invalidate 下**：`P_i` 执行写操作发出 `BusRdX` 时，自动将 `P_{i-1}` 的旧副本清理为 `I` 态。全系统始终只有当前持锁核保留该行，历史访问核不会产生任何残留噪声。
- **在 Write-Update 下**：由于绝不失效旧副本，`P0, P1, ..., P_{m-1}` 的缓存里会不断堆积**“僵尸共享副本（Dead Sharers）”**。此后即便仅剩单个核心在独自高频修改 `X`，只要其他核里尚未因容量压力把 `X` 替换出去，共享信号线 `S-line` 就会永久保持拉高状态，迫使每一次写操作都持续向总线广播毫无意义的 `BusUpd` 流量！

综上，**写突发合并能力 + 自动剪枝僵尸副本**决定了 Write-Invalidate 在通用多核 CPU 上压倒性的带宽与能耗优势。

---

## 多级缓存包含性、伪共享根因与 GPU 非一致架构对比

### 1. 多级缓存包含性（Inclusion）与 LRU 违例解剖

单核内部拥有 L1（32–48 KB）与 L2（256 KB–2 MB）多级私有缓存时，为了只让 L2 监听外部总线（保护高速 L1 免受高频 Snoop 探测干扰），架构通常要求 $\text{L1} \subseteq \text{L2}$ 且 $\text{M}_{\text{L1}} \implies \text{M}_{\text{L2}}$。

然而，**仅仅让 L2 容量大于 L1 绝不能自动维持包含性**！根本原因在于**L1 命中对 L2 不可见，导致两级缓存的 LRU 访问历史发生分裂**：

```text
假设 L1、L2 均为 2-way Set Associative + LRU，A、B、C 均映射到 Set 0：

Step 1-2: 依次访问 A、B (L1+L2 Miss)
   L1 Set 0: [ A (LRU), B (MRU) ]       L2 Set 0: [ A (LRU), B (MRU) ]

Step 3: 反复访问 A 100 次 (全部 L1 Hit! L2 完全不知情!)
   L1 Set 0: [ B (LRU), A (MRU) ]       L2 Set 0: [ A (LRU), B (MRU) ]  <-- LRU 分裂！

Step 4: 访问 C (L1+L2 Miss)
   L1 驱逐 B -> [ C, A ]                L2 驱逐 A -> [ C, B ]
   结果：A ∈ L1 且 A ∉ L2  ===>  包含性遭到破坏！
```

**硬件修复方案（两个关键元数据位）**：
1. **L2 驱逐或监听到 `BusRdX` 时强制反向失效（Back-Invalidation）**：L2 每行增加 `in L1` 位，仅当 `in L1 = 1` 时向 L1 发送反向失效，消除不必要的 L1 标签查表干扰；
2. **写回型 L1 写命中导致 L2 数据陈旧**：L2 每行增加 `modified-but-stale` 位；当 L2 监听到外部 `BusRd`/`BusRdX` 必须刷出该行时，若该位为 1，L2 必须先向 L1 提取真实最新数据再送上总线。

### 2. 伪共享（False Sharing）的物理根因与基数排序定量分析

![并行基数排序伪共享图解：四个处理器将各自的输入分段元素分散写入共享输出数组的各个桶中，细粒度分散写极易落入同一 64B 缓存行](/assets/images/10_cachecoherence_s52.png)

在并行基数排序（Parallel Radix Sort）中，设总元素数为 $N$，元素字节宽度为 $s$（如 4 B），处理器数为 $P$，每轮处理的位数为 $r$（桶数为 $B = 2^r$）。在均匀分布下，每个处理器在每个输出桶中分配到的连续写入片段平均字节长度为：
$$L_{\text{slice}} = \frac{N \cdot s}{P \cdot 2^r}$$
- 当 $L_{\text{slice}} < 64\text{ B}$（单条缓存行大小）时，**同一个桶内的多个处理器写入必然高频撞入同一条 64 B 缓存行**，触发海量 `BusRdX` 乒乓失效——这正是 Slide 51 仿真中 Radix Sort 在 64 B–256 B 缓存行下伪共享缺失率飙升至 10%+ 的定量根因；
- 随着数组规模 $N$ 增大，$L_{\text{slice}} \gg 64\text{ B}$，伪共享仅局限于每个片段的首尾边界行（边界占比 $\propto \frac{64}{L_{\text{slice}}}$），因此伪共享随 $N$ 增大而显著衰减。

对于多线程私有统计数组（如 `int counter[NUM_THREADS]`），工程最佳实践是使用 C11/C++11 显式缓存行对齐与填充（注意避免依赖硬编码偏移而忘记数组基址对齐）：

```cpp
#include <cstddef>
struct alignas(64) PaddedCounter {
    int value = 0;
}; // sizeof(PaddedCounter) == 64，且每个元素严格起始于 64B 缓存行边界
```

### 3. 为什么 NVIDIA 独立 GPU 放弃了 L1 硬件缓存一致性？

![NVIDIA GPU 非一致 L1 + 统一共享 L2 缓存架构图：以软件显式同步与 L2 原子操作替代昂贵的跨 SMM 广播监听](/assets/images/10_cachecoherence_s62.png)

现代高端 GPU 往往拥有 80–144 个 SM（Streaming Multiprocessor），并发驻留数万个线程。若在 100+ 个 SM 的 L1 之间实施监听广播，片上广播带宽与 L1 标签监听能耗将彻底压垮吞吐率。因此 GPU 选择了**面向吞吐率的架构契约**：
- 放弃 L1 间硬件一致性（L1 默认对 L2 写直达，或显式通过 `volatile` / PTX `ld.cg` 旁路 L1）；
- 将所有跨 SM 同步汇聚到**单一逻辑统一的共享 L2 缓存**（全局 `atomicAdd` 等 RMW 指令直接在 L2 缓存行原位串行执行）；
- 在核函数启动（Kernel Launch）边界由驱动/硬件统一失效所有 L1 缓存，以极低硬件晶体管代价保障跨核函数的数据可见性。

---

## 深度演练：三大缓存一致性状态机追踪与实战自测

通过以下三道递进式硬件追踪与排查题检验你对 MSI、MESI、MOESI、MESIF、伪共享与包含性的掌握程度。建议先独立在草稿纸上完整推演，再展开核对解析。

{% details 演练 1：MSI vs. MESI 总线事务对比追踪（私有读-改-写与双核交错访问） %}
**题目**：系统包含 `P0`、`P1` 两个核心，变量 `A`、`B` 位于不同缓存行，主存初始值 `A = 10, B = 20`，初始两核缓存均为空（`I` 态）。考虑以下访存序列：
1. `P0: LD A`
2. `P0: ST A ← 11`
3. `P0: LD B`
4. `P0: ST B ← 21`
5. `P1: LD A`
6. `P1: ST A ← 12`

请分别在 **MSI** 和 **MESI** 协议下，逐行写出每步的总线事务、两核状态，并精确统计总总线事务数（不含 `Flush` 单独计次时将 `BusRd+Flush` 计为 1 次复合事务）。

---

**完整解析**：

| 步骤 | 操作 | **MSI 总线事务** | MSI: `P0(A,B)` / `P1(A,B)` | **MESI 总线事务** | MESI: `P0(A,B)` / `P1(A,B)` |
| :---: | :--- | :--- | :--- | :--- | :--- |
| 1 | `P0: LD A` | `BusRd(A)` | `(S/10, I)` / `(I, I)` | `BusRd(A)` (`S-line=0`) | `(E/10, I)` / `(I, I)` |
| 2 | `P0: ST A←11` | **`BusRdX(A)`** | `(M/11, I)` / `(I, I)` | **无（`E→M` 静默升级）** | `(M/11, I)` / `(I, I)` |
| 3 | `P0: LD B` | `BusRd(B)` | `(M/11, S/20)` / `(I, I)` | `BusRd(B)` (`S-line=0`) | `(M/11, E/20)` / `(I, I)` |
| 4 | `P0: ST B←21` | **`BusRdX(B)`** | `(M/11, M/21)` / `(I, I)` | **无（`E→M` 静默升级）** | `(M/11, M/21)` / `(I, I)` |
| 5 | `P1: LD A` | `BusRd(A)` + P0 `Flush(11)` | `(S/11, M/21)` / `(S/11, I)` | `BusRd(A)` (`S=1`) + P0 `Flush(11)` | `(S/11, M/21)` / `(S/11, I)` |
| 6 | `P1: ST A←12` | `BusRdX(A)` (P0 失效) | `(I, M/21)` / `(M/12, I)` | `BusRdX(A)` (P0 失效) | `(I, M/21)` / `(M/12, I)` |

- **定量对比**：
  - 前 4 步属于纯私有读-改-写：MSI 消耗 **4 次**总线事务，MESI 仅消耗 **2 次**（精准减少 **50%**）；
  - 第 5–6 步发生跨核共享读写：由于第 5 步 `P0` 已拉高 `S-line=1`，`P1` 只能进入 `S` 态，因此第 6 步两种协议都必须发 `BusRdX(A)`；
  - 总计：MSI 共 **6 次**总线事务，MESI 共 **4 次**总线事务。
{% enddetails %}

{% details 演练 2：MOESI 与 MESIF 跨核脏读与洁读流转追踪（何时彻底省去 DRAM 写回？） %}
**题目**：系统包含 `P0`、`P1`、`P2` 三个核心，地址 `X` 主存初始值为 `0`，三核初始均为 `I` 态。执行以下序列：
1. `P0: ST X ← 7`
2. `P1: LD X`
3. `P2: LD X`
4. `P0: ST X ← 8`
5. `P1: LD X`

请对比 **MESI**、**MESIF** 与 **MOESI** 三种协议下，这 5 步操作分别触发了多少次 **DRAM 写回（Writeback to Memory）**？以及在第 3 步 `P2: LD X` 时，三种协议分别由谁供应数据？

---

**完整解析**：

1. **MESI 协议**：
   - Step 1 (`P0: ST X←7`): `BusRdX` $\rightarrow$ `P0=M/7`, DRAM=0；
   - Step 2 (`P1: LD X`): `BusRd` $\rightarrow$ `P0` **Flush 写回 DRAM（写回第 1 次，DRAM=7）**并转 `S`，`P1=S/7`；
   - Step 3 (`P2: LD X`): `BusRd` $\rightarrow$ 由于 `P0, P1` 均为普通 `S` 态（无指定转发者），基础 MESI 需由 **DRAM 供数**（或复杂仲裁选一个 `S` 核），`P2=S/7`；
   - Step 4 (`P0: ST X←8`): `BusRdX` 失效 `P1, P2` $\rightarrow$ `P0=M/8`, DRAM=7；
   - Step 5 (`P1: LD X`): `BusRd` $\rightarrow$ `P0` **再次 Flush 写回 DRAM（写回第 2 次，DRAM=8）**并转 `S`，`P1=S/8`。
   - **MESI 总 DRAM 写回数：2 次**。

2. **MESIF 协议（Intel）**：
   - Step 1: `P0=M/7`, DRAM=0；
   - Step 2: `P0` 仍需 **Flush 写回 DRAM（第 1 次，DRAM=7）**，`P0→S`，新请求者 `P1` 接管 **`F`（Forward）态**；
   - Step 3 (`P2: LD X`): **唯一处于 `F` 态的 `P1` 通过片上缓存直传供数**（无需读慢速 DRAM！），随后 `P1→S`，最新到达者 `P2` 成为新的 **`F` 态**（典型 Intel MESIF 转移规则：最新请求者持 `F` 以降低被替换概率）；
   - Step 4: `P0=M/8`（失效 `P1, P2`）；
   - Step 5: `P0` **Flush 写回 DRAM（第 2 次，DRAM=8）**，`P0→S`，`P1→F`。
   - **MESIF 总 DRAM 写回数：2 次**（省去了 Step 3 的 DRAM 读，但未能省去脏行共享时的 DRAM 写回）。

3. **MOESI 协议（AMD）**：
   - Step 1: `P0=M/7`, DRAM=0；
   - Step 2 (`P1: LD X`): `P0` **直接片上转发脏数据 7 给 `P1`**，`P0` 由 `M → O`（Owned，仍为脏行 Owner），`P1 → S`，**DRAM 仍为 0（0 次写回！）**；
   - Step 3 (`P2: LD X`): **唯一处于 `O` 态的 `P0` 直接片上转发脏数据 7 给 `P2`**，`P2 → S`，`P0` 保持 `O`，**0 次 DRAM 访问**；
   - Step 4 (`P0: ST X←8`): `P0` 广播 `BusUpgr/BusRdX` 失效 `P1, P2`，`P0` 由 `O → M/8`；
   - Step 5 (`P1: LD X`): `P0` 再次直接片上转发 8 给 `P1`，`P0: M → O`，`P1 → S`，**DRAM 仍为 0**！
   - **MOESI 总 DRAM 写回数：0 次！**（直到 `P0` 最终因容量替换逐出 `X` 时才会触发唯一一次 DRAM 写回。）
{% enddetails %}

{% details 演练 3：伪共享定量诊断与多级缓存包含性陷阱排查 %}
**题目**：
1. 某 16 核服务器（缓存行大小 $L = 64\text{ B}$）运行并行基数排序，对 $N = 65536$ 个 32 位整型（$s = 4\text{ B}$）执行 1 轮 $r = 8$ 位（$2^8 = 256$ 个桶）的并行散射写（Scatter Write）。假设键值近似均匀分布，请计算每个核在单个桶内的平均写入字节数 $L_{\text{slice}}$，并判断伪共享是否严重？如果将每轮位数改为 $r = 4$（16 个桶），情况如何变化？
2. 某处理器采用写回式 L1 与包含式 L2（配备 `in L1` 位但设计师**忘记**实现 `modified-but-stale` 位）。请构造一个 3 步访存场景，证明该处理器会违反缓存一致性（数据值不变量）！

---

**完整解析**：

1. **并行基数排序伪共享定量评估**：
   - 当 $r = 8$（256 个桶），$P = 16$，$N = 65536$，$s = 4\text{ B}$ 时：
     $$L_{\text{slice}} = \frac{65536 \times 4\text{ B}}{16 \times 256} = \frac{262144}{4096} = 64\text{ B}$$
     尽管平均值刚好等于 1 个缓存行，但由于各桶起始偏移未按 64 B 对齐且存在统计波动，**几乎每个核在每个桶的写入都会横跨两个缓存行并与相邻核的写入区重叠**，产生严重的伪共享与总线 `BusRdX` 乒乓！
   - 若改为 $r = 4$（16 个桶）：
     $$L_{\text{slice}} = \frac{65536 \times 4\text{ B}}{16 \times 16} = 1024\text{ B} = 16\text{ 条缓存行}$$
     此时每个核在单桶内连续独占约 16 条缓存行，仅首尾两条边界行可能发生伪共享，伪共享比例骤降至 $\le \frac{2}{16} = 12.5\%$（代价是外层串行轮数从 $32/8 = 4$ 轮翻倍为 $32/4 = 8$ 轮，需在总访存轮数与单轮伪共享之间权衡）。

2. **缺失 `modified-but-stale` 位的包含性一致性违例构造**：
   - **Step 1**：`P0` 执行 `ST X ← 1`（写缺失）。`X` 被加载入 `P0` 的 L2（状态 `M`，数据 `1`）与 L1（状态 `M`，数据 `1`），L2 的 `in L1 = 1`。
   - **Step 2**：`P0` 再次执行 `ST X ← 99`（**L1 写命中**）。由于 L1 是写回缓存，新值 `99` 仅写入 L1，**并未写穿至 L2**；此时 L2 中 `X` 状态仍为 `M`，但数据本体仍是过时的 **`1`**！
   - **Step 3**：`P1` 执行 `LD X` 并在总线上广播 `BusRd(X)`。`P0` 的 L2 监听到 `BusRd(X)`，发现自己持有 `M` 态，但因缺少 `modified-but-stale` 位（不知道 L1 中还有更新的数据），L2 直接把自身存储的陈旧值 **`1`** 执行 `Flush` 发给 `P1` 和主存！
   - **违例结果**：`P1` 读到了已过时的 `1` 而非最新写入的 `99`，直接破坏了**数据值不变量**与**写传播**性质。
{% enddetails %}
