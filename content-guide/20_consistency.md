在并行计算机体系结构栈中，**缓存一致性（Cache Coherence，L10–L12）** 与 **内存一致性模型（Memory Consistency Model，本讲 L20）** 共同构成了共享内存正确性的基石。即便硬件完美实现了 MESI 或目录式缓存一致性协议，现代乱序多核处理器依然会打破程序员直觉中的“全局串行交错”语义。本精学指南从微架构数据通路（Store Buffer、Coalescing Write Buffer、Invalidation Queue、ROB）出发，构建完整的四类重排矩阵，逐周期推演三大经典 Litmus Test（`SB`、`MP`、`IRIW`），并打通从 **SC-for-DRF 理论** 到 **C++11 内存序在 x86-64 / ARMv8 汇编映射** 的底层全链路。

## 体系结构定位：Coherence 与 Consistency 的本质边界

学习内存一致性模型的第一道门槛，是彻底厘清它与缓存一致性（Cache Coherence）之间的正交边界：

| 维度 | 缓存一致性（Cache Coherence） | 内存一致性模型（Memory Consistency Model） |
| :--- | :--- | :--- |
| **作用域** | **单一内存地址（同一缓存块）** 的读写顺序 | **多个不同内存地址（跨缓存块）** 之间的访存全局可见顺序 |
| **核心不变量** | SWMR（单写多读）与数据值传播不变量：所有核对同一地址的写序达成一致 | 定义各核内部程序序（`po`）在跨核观测中哪些必须保留、哪些允许重排 |
| **硬件实现层次** | 缓存控制器状态机（MSI/MESI/MOESI）、监听总线或目录控制器 | 核内流水线（ROB、LSQ）、Store Buffer、Invalidation Queue、互连排序规则 |
| **软件可见契约** | 对程序员几乎完全透明（仅影响伪共享等性能指标） | **直接暴露为 ISA 与编程语言内存模型契约**，决定锁、无锁结构与并发程序正确性 |

<div class="callout" markdown="1">
**核心工程洞察：MESI 完美运行 $\neq$ 顺序一致性（SC）**
缓存一致性仅确保“对地址 `X` 的所有写入存在唯一全局顺序”且“对地址 `Y` 的所有写入存在唯一全局顺序”；但它**完全不约束**核 0 对 `X` 的写入与随后对 `Y` 的读取（或对 `Y` 的写入）之间的相对先后关系。核内的 **Store Buffer** 与 **Invalidation Queue** 位于核心流水线与 L1 缓存控制器之间，处于 MESI 一致性域的“外侧”，正是跨地址重排的直接硬件源头。
</div>

## 硬件微架构根源：Store Buffer 与 Invalidation Queue 通路图解

现代超标量乱序处理器为了隐藏数十至数百周期的访存延迟，在核内执行引擎与 MESI 缓存子系统之间插入了两级关键的异步解耦队列：**写缓冲（Store Buffer）** 与 **失效队列（Invalidation Queue）**。下图展示了双核处理器中这两类硬件队列与 L1 缓存的完整微架构连接关系：

```text
+--------------------------------------+          +--------------------------------------+
|                Core 0                |          |                Core 1                |
|  +--------------------------------+  |          |  +--------------------------------+  |
|  |   OoO Execution Engine & ROB   |  |          |  |   OoO Execution Engine & ROB   |  |
|  | (Speculative Load / Load Queue)|  |          |  | (Speculative Load / Load Queue)|  |
|  +---------------+----------------+  |          |  +---------------+----------------+  |
|        | Load    | Store    ^        |          |        | Load    | Store    ^        |
|        |         v          |Bypass  |          |        |         v          |Bypass  |
|        |  +--------------+  |(Fwd)   |          |        |  +--------------+  |(Fwd)   |
|        |  | Store Buffer |--+        |          |        |  | Store Buffer |--+        |
|        |  | (FIFO or OOO)|           |          |        |  | (FIFO or OOO)|           |
|        |  +------+-------+           |          |        |  +------+-------+           |
|        v         | Drain (on M state)|          |        v         | Drain (on M state)|
|  +---------------+----------------+  |          |  +---------------+----------------+  |
|  |       L1 Data Cache (MESI)     |  |          |  |       L1 Data Cache (MESI)     |  |
|  +-------+----------------+-------+  |          |  +-------+----------------+-------+  |
|          |                ^          |          |          |                ^          |
|          | BusRd /        | Apply    |          |          | BusRd /        | Apply    |
|          | BusRdX         | Inv      |          |          | BusRdX         | Inv      |
|          |         +------+-------+  |          |          |         +------+-------+  |
|          |         | Invalidation |  |          |          |         | Invalidation |  |
|          |         |    Queue     |  |          |          |         |    Queue     |  |
|          |         +------+-------+  |          |          |         +------+-------+  |
+----------+----------------+----------+          +----------+----------------+----------+
           |                ^                                |                ^
===========+================+================================+================+===========
                        Coherent Interconnect / Snoop Bus / Directory
                                             |
                                    +--------+--------+
                                    | Shared LLC/DRAM |
                                    +-----------------+
```

结合该硬件通路，可以精确追溯导致四类跨地址重排的微架构根因：
1. **Store Buffer 引发 `W → R` 重排**：当 Core 0 执行 `Store X = 1` 时，若 `X` 在本地 L1 中处于 `S` 或 `I` 状态，Core 0 需向总线发送 `BusRdX` / `BusUpgr` 获取独占权（`M` 状态）。为避免流水线停顿数十周期，Core 0 将 `(X, 1)` 写入 **Store Buffer** 即宣告该指令退休，紧接着发出的 `Load Y` 直接绕过 Store Buffer 命中本地 L1（返回旧值 `Y`）。于是，**`Load Y` 的全局生效点早于 `Store X` 刷入 L1 的序列化点**。
2. **Store-to-Load Forwarding（本地写缓冲旁路）**：如果 Core 0 在 `Store X = 1` 之后紧接着读取**同一个地址** `Load X`，硬件通过 CAM（内容寻址存储器）检索 Store Buffer 并将 `1` 直接前递给 Load，从而维护单核程序序语义；但此时其他核仍无法观测到 `X = 1`。
3. **Coalescing / OOO Write Buffer 引发 `W → W` 重排**：如果 Store Buffer 不是严格 FIFO 排空，而是允许对不同缓存行的写操作按缓存命中情况乱序提交或写合并（例如 `X` 未命中 L1 仍在等 `BusRdX`，而随后的 `Store Ready = 1` 恰好在 L1 处于 `M` 状态直接写入），就会导致 `Ready = 1` 先于 `X = 1` 对其他核可见。
4. **Invalidation Queue 引发 `R → R` 重排**：当 Core 1 收到来自 Core 0 的 `Invalidate(A)` 消息时，为了立即回复 `Invalidate Ack`（不阻塞 Core 0 的写完成），Core 1 将失效请求先压入 **Invalidation Queue**，而 L1 中 `A` 的缓存行暂时仍标记为有效（`S`）。若 Core 1 此时先读到新的 `Ready = 1`（通过 `BusRd`），随后读取 `A` 时直接命中尚未被失效队列清理的 L1 陈旧副本，就会出现 `R → R` 逻辑重排。
5. **乱序推测加载与非阻塞缓存引发 `R → R` 与 `R → W` 重排**：在乱序处理器 ROB 中，若较早的 `Load Ready` 发生 L1 缺失，后续无依赖的 `Load A` 可能提前推测命中 L1 绑定旧值；同理，若较早的 `Load` 阻塞而较晚的 `Store` 提前提交至外部可见层（在弱序架构中无严格控制依赖约束时），即构成 `R → W` 重排。

官方课件 Slide 14 用可视化方式展示了这种核内乱序窗口在跨线程观测下呈现的效果——在无内存屏障约束时，各线程发射窗口内的独立访存事件在全局序列化时间轴上的落点顺序可被硬件任意交错：

![Slide 14：各线程乱序执行窗口与缓冲机制导致跨线程观测到的访存全局生效顺序发生任意交错](/assets/images/20_consistency_s14.png)

## 内存一致性模型谱系：完整四类重排矩阵

以 Lamport（1979）的**顺序一致性（SC）**为基准锚点，不同硬件体系结构选择性地放宽了 `W→R`、`W→W`、`R→R`、`R→W` 四类程序序约束，以及 **Store-Buffer Forwarding** 与 **Write Atomicity（写原子性 / 多副本原子性）** 特性。

![Slide 19：Lamport 顺序一致性（SC）单端口全局序列化抽象——任意时刻全局仅存在唯一的线性访存全序](/assets/images/20_consistency_s19.png)

下表汇总了四大主流内存一致性模型的核心约束矩阵（其中 **禁止** 表示硬件严格保证程序序不可违背；**允许** 表示在无显式屏障时硬件可重排）：

| 访存序 / 微架构特性 | SC（顺序一致性） | TSO（x86-64 / SPARC TSO） | PSO（SPARC PSO） | Relaxed（ARMv8 / IBM POWER） | 对应微架构诱因 |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`W → R`（写后读，不同地址）** | 禁止 | **允许** | **允许** | **允许** | 每核私有 Store Buffer 延迟写刷出，后续 Load 绕过直读 L1 |
| **`W → W`（写后写，不同地址）** | 禁止 | 禁止 | **允许** | **允许** | 合并/乱序写缓冲（Coalescing / OOO Write Buffer）或分布式多路径互连 |
| **`R → R`（读后读，不同地址）** | 禁止 | 禁止 | 禁止 | **允许** | 乱序推测 Load、非阻塞缓存乱序返回、Invalidation Queue 延迟生效 |
| **`R → W`（读后写，不同地址）** | 禁止 | 禁止 | 禁止 | **允许** | 较早 Load 缺失阻塞时，无依赖的后续 Store 提前对外提交 |
| **Store-Buffer Forwarding（读自己写）** | 不适用（无缓冲） | **允许** | **允许** | **允许** | Load 命中本核尚未刷入 L1 的 Store Buffer 条目（维护单核语义，破坏严格写原子性） |
| **Write Atomicity（多副本原子性）** | **强多副本原子** | **其他多副本原子（Other-MCA）** | **其他多副本原子（Other-MCA）** | **ARMv8.2+：Other-MCA；IBM POWER / 旧版 ARMv7：非多副本原子** | 写操作是否必须经由全局统一序列化点后，才能对除写者外的任意其他核可见 |

<div class="callout" markdown="1">
**关键术语辨析：Other-Multi-Copy Atomicity（其他多副本原子性）**
严格的 Multi-Copy Atomicity（MCA）要求一次写入必须在同一逻辑瞬间对**包括写者自身在内的所有核心**同时可见——但只要存在 Store-Buffer Forwarding，写者核心总能比其他核心更早读到自己的写值，因此几乎所有现代 CPU（包括 x86-64 与 ARMv8）都不满足严格 MCA。取而代之的是 **Other-Multi-Copy Atomicity（Other-MCA）**：允许写者通过本地 Store Buffer 提前读到自己写的值，但一旦该写入对**任何一个其他核心**可见，就必须逻辑上对**所有其他核心**同时可见（即不会出现核心 2 看到写值而核心 3 仍看到旧值的传递分裂）。
</div>

## 三大经典 Litmus Test 逐周期硬件微架构推演

Litmus Test（石蕊测试）是检验内存一致性模型强弱的最小多线程程序片段。下面我们通过微架构状态表，逐周期推演 **Dekker / Store Buffering（`SB`）**、**Message Passing（`MP`）** 与 **Independent Reads of Independent Writes（`IRIW`）**。

### 案例一：Dekker / Store Buffering（`SB`，对应 Slide 21）

```c
// 初始状态：want[0] = 0, want[1] = 0（位于不同缓存行）
// Core 0                          // Core 1
want[0] = 1;   // (a) Store X      want[1] = 1;   // (c) Store Y
x = want[1];   // (b) Load  Y      y = want[0];   // (d) Load  X
// 异常结果观测目标：x == 0 && y == 0
```

- **SC 判定**：**禁止**。若 `x == 0`，则必有 $b \to c$；结合程序序 $a \to b$ 与 $c \to d$，导出全局全序 $a \to b \to c \to d$，因此 $d$ 必读到 `want[0] == 1`，与 `y == 0` 矛盾。
- **x86-64 TSO 判定**：**允许（且在真实 Intel/AMD CPU 上极易复现）**。

**逐周期微架构推演（假设初始时 `want[0]` 与 `want[1]` 均以 `S` 状态同时驻留在 Core 0 和 Core 1 的 L1 缓存中）**：

| 时钟周期 | Core 0 流水线与 Store Buffer / L1 | Core 1 流水线与 Store Buffer / L1 | 总线 / 全局视角 |
| :---: | :--- | :--- | :--- |
| **T1** | 执行 `(a) want[0] = 1`；L1 中 `want[0]` 为 `S` 态（无写权限），将 `(want[0], 1)` 压入 **SB0**，向总线发出 `BusUpgr(want[0])` | 执行 `(c) want[1] = 1`；L1 中 `want[1]` 为 `S` 态，将 `(want[1], 1)` 压入 **SB1**，向总线发出 `BusUpgr(want[1])` | 两条升级请求正在仲裁与传输中 |
| **T2** | 乱序/非阻塞执行 `(b) x = want[1]`；检查 **SB0** 无 `want[1]` 匹配 $\to$ **绕过 SB0 直接读 L1**，命中 `S` 态旧值 **`x = 0`**！ | 乱序/非阻塞执行 `(d) y = want[0]`；检查 **SB1** 无 `want[0]` 匹配 $\to$ **绕过 SB1 直接读 L1**，命中 `S` 态旧值 **`y = 0`**！ | 此时两核的 `Load` 均已完成绑定 |
| **T3** | 收到 Core 1 的 `BusUpgr(want[1])`，将 L1 中 `want[1]` 置为 `I`；同时获得 `want[0]` 的 `M` 权，**SB0** 刷出 `want[0] = 1` 至 L1 | 收到 Core 0 的 `BusUpgr(want[0])`，将 L1 中 `want[0]` 置为 `I`；同时获得 `want[1]` 的 `M` 权，**SB1** 刷出 `want[1] = 1` 至 L1 | 全局内存最终 `want[0]=1, want[1]=1`，但寄存器结果已定格为 **`(x=0, y=0)`** |

**硬件修复机理**：在 Core 0 的 `(a)` 与 `(b)` 之间、以及 Core 1 的 `(c)` 与 `(d)` 之间均插入 `MFENCE`（或将 `(a)`、`(c)` 改为隐含 `LOCK` 前缀的 `XCHG`）。当执行 `MFENCE` 时，流水线停顿并强制等待 **SB0 排空**（即获得 `M` 态并将 `want[0] = 1` 提交到 L1，且对方 L1 的旧副本已被失效）之后，才允许发射 `(b) x = want[1]`，从而彻底消除 `(0, 0)`。

---

### 案例二：Message Passing（`MP`，对应 Slide 20 & 36）

```c
// 初始状态：A = 0, Ready = 0（位于不同缓存行）
// Core 0（生产者）                 // Core 1（消费者）
A = 1;         // (a) Store A      x = Ready;     // (c) Load Ready
Ready = 1;     // (b) Store Ready  y = A;         // (d) Load A
// 异常结果观测目标：x == 1 && y == 0
```

- **SC 判定**：**禁止**（$a \to b \to c \to d$ 与 $y=0 \implies d \to a$ 矛盾）。
- **x86-64 TSO 判定**：**禁止！** 这是一个高频易错点：x86 TSO 的 Store Buffer 严格按 **FIFO 顺序排空**（维持 `W→W`），且核心不延迟应用失效或硬件维护 `R→R` 序（若推测 Load 在提交前收到针对该缓存行的失效消息，ROB 会触发 Memory Ordering Machine Clear 冲刷重执行）。因此 `MP` 在 x86-64 上不会出现 `(1, 0)`（前提是编译器未对代码重排！）。
- **PSO / ARM / Weak Relaxed 判定**：**允许**，且存在**两条完全独立的硬件故障路径**均可单独制造出 `(x=1, y=0)`：

#### 路径 A：发送端 `W → W` 重排（PSO 合并/乱序写缓冲）
假设初始时 Core 0 的 L1 独占 `Ready`（`M` 态），但缺失 `A`（`I` 态，位于 Core 1 的 L1 中处于 `S` 或 `M` 态）：
1. **T1**：Core 0 执行 `(a) A = 1`，未命中 L1，将 `(A, 1)` 暂存写缓冲并发出 `BusRdX(A)`。
2. **T2**：Core 0 执行 `(b) Ready = 1`，直接命中本地 L1 的 `M` 态！在 PSO/ARM 允许 `W→W` 重排的写缓冲下，`Ready = 1` 立刻提交至 L1 并可被总线嗅探。
3. **T3**：Core 1 执行 `(c) x = Ready`，经总线 `BusRd(Ready)` 从 Core 0 的 L1 读到 **`x = 1`**。
4. **T4**：Core 1 执行 `(d) y = A`，由于 Core 0 的 `BusRdX(A)` 尚未完成仲裁或仍在互连中，Core 1 直接命中本地 L1 旧副本，读到 **`y = 0`**！

#### 路径 B：接收端 `R → R` 重排（Invalidation Queue 延迟生效，即便发送端严格有序！）
假设 Core 0 严格按序完成了 `A = 1` 和 `Ready = 1`，但 Core 1 配备了 Invalidation Queue，且初始时 Core 1 的 L1 持有 `A = 0`（`S` 态）、未缓存 `Ready`（`I` 态）：
1. **T1**：Core 0 写入 `A = 1`，向 Core 1 发送 `Invalidate(A)`；Core 1 立即回复 `Ack`，但仅将 `Invalidate(A)` 压入 **Invalidation Queue（IQ1）**，尚未真正擦除 L1 中的 `A = 0`。
2. **T2**：Core 0 收到 `Ack` 后确认 `A = 1` 已完成，接着写入 `Ready = 1`（提交到 Core 0 的 L1）。
3. **T3**：Core 1 执行 `(c) x = Ready`，L1 缺失，发起 `BusRd(Ready)` 从 Core 0 取得最新值 **`x = 1`**。
4. **T4**：Core 1 紧接着执行 `(d) y = A`，直接命中本地 L1 中尚未被 **IQ1** 清理的 `S` 态缓存行，读出陈旧值 **`y = 0`**！

<div class="callout" markdown="1">
**双侧屏障配对定律（为什么 Slide 36 必须在 `[2]` 和 `[5]` 同时加屏障）**
- 仅在发送端 `[2]` 插入写屏障（如 ARM `DMB ISHST` / `STLR`），只能堵死**路径 A**（强制写缓冲按序刷出 `A=1` 后再写 `Ready=1`），完全无法阻止接收端 **IQ1** 或乱序推测加载触发**路径 B**；
- 仅在接收端 `[5]` 插入读屏障（如 ARM `DMB ISHLD` / `LDAR`），只能堵死**路径 B**（强制排空 IQ1 后再执行 `Load A`），无法阻止发送端触发**路径 A**；
- 唯有**生产者 Release（`[2]`）与消费者 Acquire（`[5]`）成对配合**，才能建立跨核 `synchronizes-with` 关系，彻底封杀 `(1, 0)`！
</div>

---

### 案例三：IRIW（Independent Reads of Independent Writes，独立写与独立读）

`IRIW` 是检验体系结构是否满足**多副本原子性（Other-Multi-Copy Atomicity）**的黄金标准测试，涉及 4 个核心与 2 个独立共享变量：

```c
// 初始状态：X = 0, Y = 0
// Core 0        // Core 1        // Core 2              // Core 3
X = 1;           Y = 1;           r0 = X;   // (c)       r2 = Y;   // (e)
                                  r1 = Y;   // (d)       r3 = X;   // (f)
// 异常结果观测目标：r0 == 1 && r1 == 0 && r2 == 1 && r3 == 0
```

- **直觉含义**：Core 2 观测到“先发生 `X = 1`，后发生 `Y = 1`”（`r0=1, r1=0`）；而与此同时，Core 3 观测到“先发生 `Y = 1`，后发生 `X = 1`”（`r2=1, r3=0`）。两个独立的写操作在不同观察者眼中呈现出**相互矛盾的全局先后顺序**。
- **SC 与 x86-64 TSO 判定**：**禁止！**
  - 证明：在 Other-MCA 系统中，`X = 1` 存在唯一的全局对外可见时刻 $t_X$，`Y = 1` 存在唯一的全局对外可见时刻 $t_Y$。若无 `R→R` 重排（TSO 禁止 `R→R`），则 `r0=1, r1=0` 严格推出 $t_X < t_Y$；而 `r2=1, r3=0` 严格推出 $t_Y < t_X$，构成矛盾！
- **非多副本原子架构（如 IBM POWER、早期 ARMv7）判定**：**允许——即便 Core 2 与 Core 3 内部完全没有发生 `R→R` 指令重排！**
  - **微架构成因**：假设 Core 0 与 Core 2 共享同一个物理核心的 SMT 写缓冲（或位于同一多芯片 Socket / 共享 L2 节点内），Core 1 与 Core 3 位于另一个 Socket 内。Core 0 写入 `X = 1` 后，该值先通过近端共享缓冲/节点对 Core 2 可见（`r0 = 1`），但尚未跨片间互连传播到远端 Socket 的 Core 3（导致 Core 3 读到 `r3 = 0`）；对称地，Core 1 的 `Y = 1` 先对同节点的 Core 3 可见（`r2 = 1`），尚未传播到 Core 2（导致 `r1 = 0`）。
- **架构演进差异**：
  - **x86-64**：原生禁止 IRIW（无需任何屏障）。
  - **ARMv8.2+**：架构规范正式收紧为 **Other-Multi-Copy Atomic**——只要在 Core 2 的 `(c)(d)` 之间与 Core 3 的 `(e)(f)` 之间保证 `R→R` 顺序（例如插入 `DMB ISHLD` 或使用地址依赖 / `LDAR`），即严格禁止 IRIW。
  - **IBM POWER**：属于非多副本原子模型，仅靠轻量级 `lwsync` 或读依赖**不足以**禁止 IRIW，必须使用重量级全局屏障 `sync`（`hwsync`）。

## 弱序、释放一致性与 SC-for-DRF 契约

在硬件层面，为了避免像 SC 那样将处理器利用率压低至 17%–42%（Gupta et al., ISCA '91），同时又让程序员免于在每一行普通代码上手动推理微架构重排，体系结构界与编程语言界确立了现代并发系统的基石契约——**SC-for-DRF（Sequential Consistency for Data-Race-Free Programs，Adve & Hill 1990）**。

### Weak Ordering（WO）与 Release Consistency（RC）的演进

![Slide 32：弱序模型（WO）——在 SYNCH 边界之间释放全部单核重排优化，在 SYNCH 前后双向排空以保证合理同步程序的 SC 等价性](/assets/images/20_consistency_s32.png)

对比 Slide 32（WO）与 Slide 37（RC）的访存约束方向，可以用**单向渗透屏障模型**（工程界常称 *Roach Motel* 语义）精确刻画 Release Consistency 对 WO 的优化：

```text
  [ 区段 1：临界区之前的访存 ]
        |   (在 RC 下可向下移入临界区！)
        v
  ==== ACQUIRE (单向屏障：阻止下方访存上浮) ====
        ^   (严禁越过 ACQUIRE 上移！)
  [ 区段 2：临界区内部受保护的访存 ]
        v   (严禁越过 RELEASE 下移！)
  ==== RELEASE (单向屏障：阻止上方访存下沉) ====
        ^   (在 RC 下可向上移入临界区！)
        |
  [ 区段 3：临界区之后的访存 ]
```

- **为何允许区段 1 下移、区段 3 上移？** 将原本位于临界区外的操作移入锁保护范围内，只会缩小外部并发窗口、**增强**互斥保护，绝不会引入原本不存在的数据竞争；
- **为何严禁区段 2 上浮或下沉？** 若临界区内的共享数据读写逃逸到 `ACQUIRE` 之前或 `RELEASE` 之后，就会在未持有锁的状态下暴露给其他线程，直接酿成数据竞争！

### 内存屏障的真实微架构语义澄清

![Slide 35：MFENCE 并非数据广播推送指令，而是通过停顿本核流水线与排空队列，在全局事件流中建立跨核可观测的局部偏序](/assets/images/20_consistency_s35.png)

从硬件状态机视角解读 Slide 35 的核心结论：
- 执行 `MFENCE` 的核心**不会向其他核心发送任何“强制刷新数据包”**；
- `MFENCE` 所做的仅仅是**本地化阻塞**：挂起本核后续访存发射，直到本核 **Store Buffer 全部排空到全局一致性域**（获得对应缓存行 `M` 态并收到全部 `Invalidate Ack`）且本核所有在途 `Load` 均完成值绑定；
- 由此在全局时间轴上强行构造出一道偏序切割线（Partial Order Cut）：本核屏障之前的所有访存操作 $O_{\text{pre}}$ 必然全局先于屏障之后的所有访存操作 $O_{\text{post}}$，记为 $O_{\text{pre}} \prec O_{\text{post}}$。

### SC-for-DRF 定理与 C++11 内存序到 x86-64 / ARMv8 的汇编映射

C++11 / C11 与 Rust 内存模型将 **Release Consistency（Acquire/Release）** 与 **SC-for-DRF** 正式纳入语言规范，通过三个偏序关系定义跨线程可见性：
1. **Sequenced-Before（`sb`）**：同一线程内的程序求值顺序；
2. **Synchronizes-With（`sw`）**：若线程 A 对原子变量 `M` 执行 `store(v, memory_order_release)`，且线程 B 对同一个 `M` 执行 `load(memory_order_acquire)` 读到了值 `v`（或该 release 写所主导的 release sequence 中的值），则称 A 的 store 与 B 的 load 建立同步关系 $\text{Store}_A \xrightarrow{\text{sw}} \text{Load}_B$；
3. **Happens-Before（`hb`）**：`sb` 与 `sw` 的传递闭包：
   $$a \xrightarrow{\text{sb}} b \;\land\; b \xrightarrow{\text{sw}} c \;\land\; c \xrightarrow{\text{sb}} d \;\implies\; a \xrightarrow{\text{hb}} d$$

**SC-for-DRF 定理**：如果一个程序在顺序一致性（SC）语义下的所有可能执行路径中均不存在数据竞争（即任意两个不同线程的冲突非原子访存都已被 `hb` 偏序串联），那么该程序在遵循语言规范的任意弱序硬件平台上执行，其可观测行为**严格等价于 SC 机器**。

#### C++11 原子操作在 x86-64（TSO）与 ARMv8（AArch64）上的编译映射对照表

下表揭示了系统性能优化中最具实战价值的底层真相——**为什么同样的 `acquire`/`release` 代码在 x86-64 上几乎“免费”，而在 ARMv8 上必须付出显式硬件排序指令代价**：

| C++11 原子操作 | 语义约束 | x86-64（TSO）汇编映射 | ARMv8（AArch64）汇编映射 | 微架构开销深度解析 |
| :--- | :--- | :--- | :--- | :--- |
| `load(relaxed)` | 仅保证单地址原子性，无跨地址序 | `MOV reg, [mem]` | `LDR reg, [mem]` | 两端均无硬件屏障，仅保证对齐访存原子 |
| `store(relaxed)` | 仅保证单地址原子性，无跨地址序 | `MOV [mem], reg` | `STR reg, [mem]` | 允许写入 Store Buffer / 乱序写缓冲 |
| `load(acquire)` | 禁止后续 `R`/`W` 上浮越过此 Load（阻断 `R→R`, `R→W`） | **`MOV reg, [mem]`**（零额外硬件指令！） | **`LDAR reg, [mem]`**（或 `LDR + DMB ISHLD`） | **x86 TSO 硬件天生禁止 `R→R` 与 `R→W`**，故仅需阻止编译器重排；ARMv8 需 `LDAR` 禁止后续访存提前 |
| `store(release)` | 禁止先前 `R`/`W` 下沉越过此 Store（阻断 `R→W`, `W→W`） | **`MOV [mem], reg`**（零额外硬件指令！） | **`STLR reg, [mem]`**（或 `DMB ISH + STR`） | **x86 TSO 硬件天生禁止 `R→W` 与 `W→W`**（FIFO Store Buffer），故仅需编译器屏障；ARMv8 需 `STLR` 等待先前访存完成 |
| `load(seq_cst)` | 全局单一 SC 序列 + Acquire 语义 | **`MOV reg, [mem]`**（与 `store(seq_cst)` 配套） | **`LDAR reg, [mem]`** | x86 只需在 `store(seq_cst)` 端排空写缓冲，即可阻止 `W→R`；ARMv8 的 `LDAR` 配合 `STLR` 天然满足 RCsc |
| `store(seq_cst)` | 全局单一 SC 序列 + Release 语义 + 阻断 `W→R` | **`XCHG [mem], reg`**（或 `MOV + MFENCE`） | **`STLR reg, [mem]`** | **x86 TSO 唯一违背 SC 的是 `W→R`**，因此 `store(seq_cst)` 必须用隐含 `LOCK` 的 `XCHG` 或 `MFENCE` 排空 Store Buffer（代价约 20–40 周期）！ |
| `atomic_thread_fence(seq_cst)` | 独立全向内存屏障 | **`MFENCE`**（或 `LOCK OR [rsp], 0`） | **`DMB ISH`** | 强行停顿核内流水线并排空 Store Buffer 与同步域 |

<div class="callout" markdown="1">
**为什么 ARMv8 的 `LDAR` / `STLR` 在 `seq_cst` 下无需额外 `DMB`？**
ARMv8 指令集专门定义了 **RCsc（Release Consistency with sequentially consistent synchronization）** 硬件原语：`LDAR`（Load-Acquire）与 `STLR`（Store-Release）不仅分别承担单向 Acquire/Release 语义，硬件还额外保证 **程序序上 `STLR` 之后的 `LDAR` 绝不会被重排（禁止 `STLR → LDAR` 的 `W→R` 重排）**！这一精妙的 ISA 设计，使得 C++11 的 `memory_order_seq_cst` 在 ARMv8 上可以直接编译为单条 `STLR`/`LDAR` 指令，而不必退化为更重型的全核 `DMB ISH` 屏障。
</div>

<div class="callout" markdown="1">
**高危工程陷阱：`volatile` $\neq$ `std::atomic`（C/C++ 中切勿用 `volatile` 做线程同步）**
在 C/C++ 中，`volatile` 的唯一语义是告知编译器“不要将对该内存位置的访问优化缓存到寄存器中，也不要合并/消除相邻的 `volatile` 访问”（主要用于 MMIO 硬件寄存器与信号处理函数）。它**既不保证多核写操作原子性，也不会发射任何 `MFENCE`/`LDAR`/`STLR` 硬件屏障，甚至不阻止编译器将普通非 `volatile` 访存越过 `volatile` 变量进行重排**。跨线程同步必须严格使用 C++11 `<atomic>` 或显式并发原语。
</div>

## 深度推导与 Litmus Test 实战演练

{% details 实战推导 1：修复 Slide 39 中的 Peterson 互斥锁（x86-64 TSO vs ARMv8 vs C++11） %}
**题目（对应课件 Slide 39 读者练习）**：考察经典双线程 Peterson 互斥算法（线程 `i` 与对方线程 `j = 1 - i`，初始 `want[0] = want[1] = false, turn = 0`）：

```c
want[i] = true;                  // (1) Store want[i]
turn = j;                        // (2) Store turn
while (want[j] && turn == j)     // (3) Load want[j], (4) Load turn
    continue;
/* ... critical section ... */   // (5) CS loads & stores
want[i] = false;                 // (6) Store want[i]
```

1. 在 **x86-64（TSO）** 架构上，哪些访存重排会导致两个线程同时进入临界区？应当在何处插入何种最小开销的屏障？为什么 `SFENCE` 和 `LFENCE` 在此处均无法修复该漏洞？
2. 在 **ARMv8（Relaxed）** 或 **C++11 `<atomic>`** 中，需要为每条操作指定怎样的最小完备内存序？

**完整推导与解答**：

1. **x86-64（TSO）故障分析与最小修复**：
   - **关键重排点**：在 `(2) turn = j`（Store）与 `(3) Load want[j]`（Load）之间构成 **`W → R` 对**！在 TSO 硬件上，线程 0 将 `want[0] = true` 和 `turn = 1` 压入 Store Buffer 后尚未刷入 L1，就直接绕过 Store Buffer 读取旧值 `want[1] == false`；对称地，线程 1 也绕过 Store Buffer 读取旧值 `want[0] == false`。两线程均立即跳出 `while` 循环，**同时闯入临界区，互斥彻底失效**（本质上退化为 `SB` 异常）！
   - **其他顺序在 x86 TSO 下是否安全？**
     - `(1) Store want[i]` $\to$ `(2) Store turn` 是 `W → W`，x86 TSO 原生保证；
     - `(3)/(4) Load` $\to$ `(5) CS` 是 `R → R` / `R → W`，x86 TSO 原生保证；
     - `(5) CS` $\to$ `(6) Store want[i] = false` 是 `R → W` / `W → W`，x86 TSO 原生保证（但需加编译器屏障 `asm volatile("" ::: "memory")` 防止编译器将临界区代码移出）。
   - **x86 最小修复方案**：仅需在 `(2) turn = j` 与 `(3) while (...)` 之间插入**一条 `MFENCE`**（或用 `XCHG` 执行 `turn = j`），强制将 `want[i] = true` 与 `turn = j` 全部从 Store Buffer 排空至 L1 之后，再读取 `want[j]`！
   - **为何 `SFENCE` 和 `LFENCE` 无效？** `SFENCE` 仅约束 `W → W`（无法阻止后续 `Load want[j]` 绕过写缓冲提前读），`LFENCE` 仅约束 `R → R`（不等待之前的 `Store` 从 Store Buffer 排空）。只有 `MFENCE`（或 `LOCK` 前缀指令）才能阻断 `W → R`！

2. **ARMv8 / C++11 跨平台最小完备原子序方案**：
   在 ARMv8 等全放松架构上，`(1)→(2)` 的 `W→W`、`(3)→(5)` 的 `R→R/W`、`(5)→(6)` 的 `R/W→W` 均可能重排，且 `(1)/(2)` 到 `(3)` 的 `W→R` 需要全局顺序保证：
   - `(1)` `want[i].store(true, std::memory_order_relaxed);`（紧跟 `(2)` 的 `seq_cst` / `acq_rel` 即可兜底其不晚于 `(2)` 可见，为稳妥和满足 SC 全序亦可使用 `seq_cst` 或在 `(2)` 使用 `exchange(j, memory_order_acq_rel)` + 屏障；最清晰且保证 SC 互锁的标准写法如下）
   - 标准且高效的 C++11 写法：
     ```cpp
     want[i].store(true, std::memory_order_relaxed);
     // exchange 既写入 turn=j，又施加全向 seq_cst 屏障：阻止 want[i]=true 下沉，且阻止后续 load 上浮
     turn.exchange(j, std::memory_order_acq_rel); // 注：若不借助 seq_cst，还需确保与对方 load want[j] 构成 SB 阻断，故应使用 memory_order_seq_cst！
     ```
     更严谨地分析：由于 Peterson 锁依赖类似 `SB` 的跨变量全序（线程 0 写 `want[0]` 后读 `want[1]`，线程 1 写 `want[1]` 后读 `want[0]`），必须让 `want[i]` 的写与 `want[j]` 的读同处单一 `seq_cst` 全序中（或者显式使用 `std::atomic_thread_fence(std::memory_order_seq_cst)`）：
     ```cpp
     want[i].store(true, std::memory_order_relaxed);
     turn.store(j, std::memory_order_relaxed);
     std::atomic_thread_fence(std::memory_order_seq_cst); // 阻断 (1)(2) 与 (3)(4) 间 W->R 及 W->W
     while (want[j].load(std::memory_order_acquire) &&
            turn.load(std::memory_order_relaxed) == j) {
         // spin
     }
     /* ... critical section ... */
     want[i].store(false, std::memory_order_release);     // 阻止临界区访存下沉到解锁之后
     ```
   - 验证：如果 `(1)` 与 `(2)` 之间无屏障，若线程 0 的 `turn = 1` 先于 `want[0] = true` 被观测，可能发生：线程 0 写 `turn = 1` $\to$ 线程 1 写 `want[1] = true`、写 `turn = 0`、读 `want[0] == false` 进入临界区 $\to$ 线程 0 再写 `want[0] = true`、读 `turn == 0` 也进入临界区！因此 **`(1)` 与 `(2)` 之间也必须保证 `W → W` 有序**！即 `(2)` 必须至少为 `turn.store(j, std::memory_order_release)`（或 `turn.exchange(j, std::memory_order_seq_cst)`），以保证 `want[i] = true` 先于 `turn = j` 对外可见，且 `want[j].load(memory_order_acquire)` 配合 `seq_cst` 屏障保证互斥与临界区隔离。
{% enddetails %}

{% details 实战推导 2：Slide 36 屏障定位穷举证明 & RC 相邻临界区单向渗透分析 %}
**题目**：
1. 在 Slide 36 的 `MP` 案例（`P0: [1] A=1; [2] Ready=1; [3]` 与 `P1: [4] x=Ready; [5] y=A; [6]`）中，为什么在 `[1]`、`[3]`、`[4]`、`[6]` 这四个位置插入 `MFENCE` 对修复 `(x=1, y=0)` 毫无帮助？
2. 考察线程 0 依次执行两个独立临界区时的 Release Consistency（`ACQUIRE`/`RELEASE`）单向屏障行为：
   ```c
   // 临界区 1 结束：
   X = 1;                 // (a)
   RELEASE(L1);           // (b) 对应 store(release)
   // 临界区 2 开始：
   ACQUIRE(L2);           // (c) 对应 load(acquire)
   r = Y;                 // (d)
   ```
   在纯 `Acquire`/`Release` 语义（非 `seq_cst`）下，`(c) ACQUIRE(L2)` 能否重排到 `(b) RELEASE(L1)` 之前？这会引发什么后果？

**完整推导与解答**：

1. **Slide 36 四个错误候选点的反证**：
   - **`[1]`**：位于 `A=1` 之前，仅阻止比 `A=1` 更早的访存与 `A=1` 重排，对 `A=1` 和 `Ready=1` 之间的 `W→W` 重排零约束；
   - **`[3]`**：位于 `Ready=1` 之后，当执行到 `[3]` 时，`Ready=1` 可能早已先于 `A=1` 对 `P1` 可见，为时已晚；
   - **`[4]`**：位于 `x=Ready` 之前，无法阻止 `P1` 推测提前读取 `y=A` 或从 Invalidation Queue 未清理的旧缓存读取 `A`；
   - **`[6]`**：位于 `y=A` 之后，当屏障执行时 `y` 早已绑定旧值 `0`。
   - **唯一最小正确解**：`[2]`（隔离 `A=1` 与 `Ready=1`）+ `[5]`（隔离 `x=Ready` 与 `y=A`）。

2. **`RELEASE` 紧跟 `ACQUIRE` 的“双向穿透”效应**：
   - 根据 Release Consistency 的单向定义：
     - `RELEASE(L1)` 只禁止**它之前的访存**下沉到它之后，**并不禁止**它之后的访存上浮到它之前；
     - `ACQUIRE(L2)` 只禁止**它之后的访存**上浮到它之前，**并不禁止**它之前的访存下沉到它之后！
   - 因此，在纯 `RCpc`（如 x86 TSO 映射的 `MOV` 实现 `release`/`acquire`）语义下，**`ACQUIRE(L2)`（一次 Load）完全合法地重排到 `RELEASE(L1)`（一次 Store）之前**（这就是 `W → R` 重排）！进而 `(d) r = Y` 虽不能越过 `ACQUIRE(L2)`，但可以随着 `ACQUIRE(L2)` 整体提前到 `RELEASE(L1)` 之前，甚至与 `(a) X = 1` 发生交错！
   - **工程结论**：
     - 如果 `L1` 与 `L2` 保护的是互不相干的数据结构，这种重排是安全且提升性能的；
     - 但如果两个线程通过 `L1` 与 `L2` 构成类似 Dekker/SB 的跨锁协议（线程 0 释放 `L1` 后立刻探测 `L2`，线程 1 释放 `L2` 后立刻探测 `L1`），仅用 `acquire`/`release` 会违反全局顺序一致性，此时必须升级为 `memory_order_seq_cst`（在 x86 上插入 `MFENCE`/`XCHG`，或在 ARMv8 上依赖 `STLR → LDAR` 的 RCsc 硬件排序）来阻断 `RELEASE → ACQUIRE` 重排！
{% enddetails %}

{% details 实战推导 3：三核因果传递性 `WRC`（Slide 18）与双核 Load Buffering `LB` 深度诊断 %}
**题目**：考察以下两个高级 Litmus Test（所有共享变量初始均为 `0`）：

**测试 A：`WRC`（Write-to-Read Causality，对应 Slide 18 的三核缓存副本案例）**
```c
// Core 0          // Core 1               // Core 2
A = 1;             r0 = A;                 r1 = B;
                   B = 1;                  r2 = A;
// 目标结果：r0 == 1 && r1 == 1 && r2 == 0
```

**测试 B：`LB`（Load Buffering，读缓冲 / 因果循环测试）**
```c
// Core 0                    // Core 1
r0 = X;                      r1 = Y;
Y = 1;                       X = 1;
// 目标结果：r0 == 1 && r1 == 1
```

请分别分析 `WRC` 与 `LB` 的目标结果在 **SC**、**x86-64 TSO**、**ARMv8（无屏障）** 与 **IBM POWER（无屏障）** 下是否可能发生，并给出硬件诱因与 C++11 最小修复内存序。

**完整推导与解答**：

1. **`WRC`（`r0=1, r1=1, r2=0`）分析**：
   - **SC**：**禁止**（`A=1` $\to$ `r0=A` $\to$ `B=1` $\to$ `r1=B` $\to$ `r2=A`，故 `r2` 必为 `1`）。
   - **x86-64 TSO**：**禁止！** 原因：(1) TSO 禁止 Core 1 的 `R→W` 重排（`B=1` 必晚于 `r0=A`）；(2) TSO 禁止 Core 2 的 `R→R` 重排（`r2=A` 必晚于 `r1=B`）；(3) x86 满足 **Other-Multi-Copy Atomicity**——一旦 Core 1 读到 `A=1`，`A=1` 已对全局所有其他核可见，故随后 Core 2 读 `A` 必为 `1`。
   - **ARMv8（无屏障）**：**允许！** 诱因包括 Core 1 发生 `R→W` 重排（先推测写出 `B=1`）或 Core 2 发生 `R→R` 重排（提前读到旧 `A=0`）。
   - **IBM POWER（无屏障）**：**允许**，且即便在 Core 1 和 Core 2 内部施加局部序，若无多副本原子传播（`lwsync` / `sync`），仍可能因非多副本原子性（如 Slide 18 所示，`A=1` 先到 Core 1 而迟到 Core 2）出现 `r2=0`。
   - **C++11 最小修复方案（实现累积传递 Release-Acquire 链）**：
     - Core 0: `A.store(1, memory_order_release);`
     - Core 1: `r0 = A.load(memory_order_acquire); B.store(1, memory_order_release);`
     - Core 2: `r1 = B.load(memory_order_acquire); r2 = A.load(memory_order_relaxed);`
     - 推导：`A=1` $\xrightarrow{\text{sw}}$ `r0=A` $\xrightarrow{\text{sb}}$ `B=1` $\xrightarrow{\text{sw}}$ `r1=B` $\xrightarrow{\text{sb}}$ `r2=A`，由 `happens-before` 传递性强制 `A=1` $\xrightarrow{\text{hb}}$ `r2=A`，彻底封杀 `r2 == 0`！

2. **`LB`（`r0=1, r1=1`）分析**：
   - **SC**：**禁止**。若 `r0=1`，必有 `X=1` $\to$ `r0=X` $\to$ `Y=1` $\to$ `r1=Y`，与 `r1=1` 形成环路矛盾。
   - **x86-64 TSO**：**禁止！** 因为 TSO 严格禁止 `R → W` 重排（现代乱序 CPU 绝不允许未提交的推测性 `Store` 提前对外可见）。
   - **ARMv8 / IBM POWER（架构规范层面）**：**允许！** 在架构抽象规范下，由于 `r0 = X` 与 `Y = 1` 之间既无数据依赖也无控制依赖，弱序模型允许 `R → W` 重排（Store 提前于无依赖的 Load 执行），从而在理论上产出 `r0=1, r1=1`（注：在微架构实现上，真实 CPU 为避免“凭空生值 / Out-of-Thin-Air”悖论，很少将推测 Store 提前暴露给外部缓存，但**编译器优化**在 `memory_order_relaxed` 下完全可能直接将 `Y = 1` 挪到 `r0 = X` 之前，导致真实运行时复现 `r0=1, r1=1`！）。
   - **C++11 最小修复方案**：仅需阻止至少一侧的 `R → W` 重排即可打破环路——例如将 Core 0 的读升级为 `r0 = X.load(memory_order_acquire)`（或将 `Y.store(1, memory_order_release)`），阻止 `Y=1` 上浮到 `r0=X` 之前；对称地在两侧使用 `acquire`/`release` 可完全保证 `LB` 在任意架构与编译器下禁止 `(1, 1)`。
{% enddetails %}
