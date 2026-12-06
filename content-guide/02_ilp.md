这一讲是 CMU 15-418 从“单线程程序如何被现代 CPU 硬件加速”过渡到“显式多核 / SIMD / GPU 并行编程”的关键枢纽。理解乱序执行（Out-of-Order Execution, OoO）的内部电路代价与定量边界，你不仅能一眼看穿紧凑循环为何卡在某个特定 IPC，更能从硅片面积、功耗与 $O(W^2)$ 复杂度墙的底层物理事实出发，彻底明白**为什么现代计算体系结构必须放弃继续堆宽单核 ILP，转而把显式并行的重担交给多核与 GPU 程序员**。

---

## 一、体系结构全景定位：隐式 ILP vs. 显式并行

在计算机体系结构演进史中，所有微架构技术都在回答同一对核心问题：**并行性从何而来？由硬件隐式发掘，还是由软件显式暴露？**

![Slide 2：多类处理器概览——CPU（Intel Core i7）、GPU、FPGA（Intel Stratix 10）与网络/专用交换机芯片等硬件形态对比，引出“为何存在如此多处理器架构及其本质差异”的核心问题](/assets/images/02_ilp_s02.png)

对比两块相隔二十年的标志性芯片版图——**Intel Pentium 4 "Northwood"（2002）**与 **NVIDIA H100（2022）**——即可看清两种截然相反的硅片面积分配策略：

| 架构维度 | 现代通用 CPU（如 Intel/AMD/Apple 核心） | 现代 GPU（如 NVIDIA H100） |
| :--- | :--- | :--- |
| **目标负载** | 串行或少线程代码，控制流复杂、延迟敏感 | 大规模数据并行 / 吞吐优先工作负载 |
| **并行抽象** | **隐式、细粒度 ILP**：ISA 维持单线程顺序假象 | **显式、粗粒度 TLP & DLP**：软件通过线程块/Warp 显式声明 |
| **硅片面积占比** | 绝大部分消耗在**控制与调度**（分支预测、重命名、发射队列、ROB、多层大缓存），算术单元占比极小 | 绝大部分直接部署**执行单元**（FP32/FP64/Tensor Core），其余用于高带宽内存与互连 I/O |
| **核心数量级** | 数个至数十个高复杂度大核 | 数千个轻量化执行通道（分布在百余个 SM 内） |
| **编程门槛与可移植性** | 硬件自动兜底，串行软件性能可移植性好 | 必须显式重写并行算法并精细管理内存局部性 |

<div class="callout" markdown="1">
**核心契约：$\text{ISA} : \mu\text{Arch} \equiv \text{Interface} : \text{Implementation}$**

指令集体系结构（ISA）向程序员承诺“指令按程序顺序、一次执行一条”。现代 CPU 的所有微架构魔法（流水线、超标量、乱序执行、分支投机）都隐藏在 ISA 契约之下：芯片内部可以同时让数百条指令乱序并发飞行，但对外暴露的寄存器状态、内存可见性与异常现场必须与严格顺序执行**逐比特等价**。
</div>

---

## 二、流水线、三大冒险与分支误预测 CPI 惩罚推导

### 2.1 流水线的延迟—吞吐权衡与深度上限

将单条指令的组合逻辑切分为 $N$ 个均衡阶段（每级耗时 $t_{\text{stage}}$，寄存器锁存与时钟偏斜开销为 $t_{\text{latch}}$）：

- **非流水线**：单条指令延迟 $L_{\text{seq}} = N \cdot t_{\text{stage}}$，吞吐率 $\Theta_{\text{seq}} = \frac{1}{N \cdot t_{\text{stage}}}$，任意时刻 $1 - \frac{1}{N}$ 的硬件空闲（4 级即 75% 空闲）。
- **理想 $N$ 级流水线**：单条指令延迟略增为 $L_{\text{pipe}} = N \cdot (t_{\text{stage}} + t_{\text{latch}})$，但吞吐率飙升至：

$$\Theta_{\text{pipe}} = \frac{1}{t_{\text{stage}} + t_{\text{latch}}} \implies \text{Speedup} = \frac{N \cdot t_{\text{stage}}}{t_{\text{stage}} + t_{\text{latch}}} \xrightarrow{t_{\text{latch}} \ll t_{\text{stage}}} N$$

然而在真实硅片中，流水线深度 $N$ 并非越深越好，通常在 $N \approx 14\text{–}18$ 级即达到收益拐点，原因有四：
1. **锁存开销下界**：$t_{\text{stage}}$ 缩小时，$t_{\text{latch}}$（触发器建立/保持时间 + 时钟偏斜）占比急剧上升；
2. **前递网络膨胀**：多级执行与访存阶段之间需要全连接旁路多路复用器，连线电容与组合延迟反而拖慢主频；
3. **功耗墙限制**：动态功耗 $P_{\text{dyn}} \propto C V^2 f$，单纯提高主频 $f$ 导致功耗失控（Pentium 4 Prescott 31 级流水线即为历史反面教材）；
4. **分支误预测冲刷惩罚随深度线性放大**。

### 2.2 三大数据依赖与流水线冒险形式化定义

设程序顺序中指令 $I_1$ 先于指令 $I_2$ 执行，令 $R(I)$ 和 $W(I)$ 分别表示指令 $I$ 读取和写入的架构寄存器集合。指令间存在三类数据依赖：

| 依赖类型 | 集合条件 | 性质 | 贯穿案例 `poly()` 中的实例 | 消除机制 |
| :--- | :--- | :--- | :--- | :--- |
| **RAW（写后读 / 真依赖）** | $W(I_1) \cap R(I_2) \neq \varnothing$ | **真依赖（Flow Dependence）**，不可消除 | `ldr r5, [r3], #4` $\to$ `cmp r1, r3`（经 `r3`）；`mla` $\to$ 下轮 `mla`（经 `r0`） | 仅能通过**前递（Forwarding）**缩短等待，或重构算法缩短关键路径 |
| **WAR（读后写 / 反依赖）** | $R(I_1) \cap W(I_2) \neq \varnothing$ | **虚假依赖（Name Dependence）** | 同轮 `mla r0, r4, r5, r0`（读 `r4`）先于 `mul r4, r2, r4`（写 `r4`）；跨轮 `mla_0` 读 `r5` 先于 `ldr_1` 写 `r5` | **硬件寄存器重命名（RAT + PRF）**彻底消除 |
| **WAW（写后写 / 输出依赖）** | $W(I_1) \cap W(I_2) \neq \varnothing$ | **虚假依赖（Name Dependence）** | `mul_0` 写 `r4` 与 `mul_1` 写 `r4`；`ldr_0` 写 `r5/r3` 与 `ldr_1` 写 `r5/r3` | **硬件寄存器重命名（RAT + PRF）** + **ROB 顺序提交**彻底消除 |

此外还有两类非数据依赖冒险：
- **控制冒险（Control Hazard）**：分支指令结果未知导致后续取指路径不确定；
- **结构冒险（Structural Hazard）**：操作数已就绪，但所需功能单元（如乘法器、访存端口）被占用。

### 2.3 分支预测失误的 CPI 惩罚公式定量推导

在深度为 $D_{\text{pipe}}$（更精确地说，从 Fetch 到分支解析确认的分支惩罚周期数 $D_{\text{pipe}}$）的流水线中，每当发生一次分支误预测（Branch Misprediction），所有处于前端与执行流水线中的错误路径投机指令都必须被**冲刷（Flush）**，重新从正确目标 PC 填充流水线，白白损失 $D_{\text{pipe}}$ 个周期的发射机会。

设：
- $\text{CPI}_{\text{ideal}}$：无分支误预测时的理想每指令周期数（对于 $W$-wide 理想超标量，$\text{CPI}_{\text{ideal}} = \frac{1}{W}$）；
- $f_{\text{br}}$：动态指令流中分支指令的占比（通用整数程序通常为 $15\%\text{–}20\%$，即每 5–7 条指令出现 1 条分支；在 `poly()` 循环体 5 条指令中含 1 条 `bne`，故 $f_{\text{br}} = 1/5 = 0.20$）；
- $p_{\text{miss}} = 1 - \text{Accuracy}$：分支误预测率；
- $D_{\text{pipe}}$：分支误预测冲刷惩罚周期数（Branch Misprediction Penalty）。

则平均每条指令因分支冲刷额外分摊的停顿周期数为 $f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}$，由此得到经典的**分支误预测 CPI 惩罚方程**：

$$\text{CPI} = \text{CPI}_{\text{ideal}} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}$$

对应到 $W$-wide 超标量处理器的有效每周期指令数（Effective IPC）为：

$$\text{IPC}_{\text{eff}} = \frac{1}{\text{CPI}} = \frac{1}{\dfrac{1}{W} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}}$$

下表以 $f_{\text{br}} = 0.20$（类似 `poly()` 循环密度）为例，定量对比不同流水线深度与发射宽度下的性能坍塌：

| 处理器配置 | $\text{CPI}_{\text{ideal}}$ | $D_{\text{pipe}}$ | $p_{\text{miss}} = 1\%$（99% 预测率） | $p_{\text{miss}} = 5\%$（95% 预测率） | $p_{\text{miss}} = 20\%$（随机分支） |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1-wide, 4 级浅流水线** | $1.00$ | $3$ | $\text{CPI}=1.006$（IPC $0.99$） | $\text{CPI}=1.030$（IPC $0.97$） | $\text{CPI}=1.120$（IPC $0.89$） |
| **4-wide, 15 级现代 OoO** | $0.25$ | $15$ | $\text{CPI}=0.280$（IPC $3.57$） | $\text{CPI}=0.400$（IPC $2.50$，降 37.5%） | $\text{CPI}=0.850$（IPC $1.18$，降 70.6%） |
| **4-wide, 30 级超深流水线** | $0.25$ | $30$ | $\text{CPI}=0.310$（IPC $3.23$） | $\text{CPI}=0.550$（IPC $1.82$，降 54.5%） | $\text{CPI}=1.450$（IPC $0.69$，降 82.8%） |

**工程洞察**：注意表格中一个反直觉的致命效应——**机器越宽（$\text{CPI}_{\text{ideal}} = 1/W$ 越小），对分支误预测越敏感！** 在 4-wide、15 级流水线上，即便预测准确率高达 $95\%$（$p_{\text{miss}} = 5\%$），实际 IPC 也会从 $4.0$ 暴跌至 $2.50$；而一旦遇到基于随机数据的不可预测分支（如未排序数组上的 `if (a[i] < threshold)`，Slide 93），IPC 会直接腰斩甚至跌至 $1$ 附近。此时**无分支编程（Branchless / Conditional Move `cmov`）**或**先排序再遍历**往往能带来数倍加速。

---

## 三、超标量乱序执行（OoO）微架构全景与逐周期追踪

### 3.1 现代超标量 OoO 处理器微架构框图（ASCII）

现代高性能 CPU 将“顺序前端 — 乱序执行引擎 — 顺序提交”封装在完整的硬件数据通路中，其核心组件协作关系如下：

```text
 ======================== IN-ORDER FRONT-END (W-wide) ========================
 +---------------------+    +--------------------+    +----------------------+
 |  Fetch & Speculate  |--->|  Decode (W-wide)   |--->|  Rename (W-wide)     |
 |  PC + I-Cache       |    |  ISA -> micro-ops  |    |  Frontend RAT +      |
 |  BTB + TAGE Pred.   |    |  (src/dst arch reg)|    |  Free Physical List  |
 +---------------------+    +--------------------+    +----------+-----------+
           ^                                                     |
           | Redirect PC & Rollback RAT on Mispredict            | Renamed uops
           |                                                     | (WAR/WAW eliminated!)
           |            +----------------------------------------+------------------+
           |            |                                        |                  |
           |            v                                        v                  v
           |   +--------------------+                 +--------------------+  +------------+
           |   | Issue Queue (IQ) / |                 |  Reorder Buffer    |  | Load/Store |
           |   | Reservation Stat.  |                 |  (ROB, Ring FIFO)  |  | Queue(LSQ) |
           |   | [src1_tag, rdy1,   |                 |  Head -> ... Tail  |  | Mem Disamb.|
           |   |  src2_tag, rdy2,   |                 |  Tracks prog order |  | & St->Ld   |
           |   |  dst_preg, rob_id] |                 |  & exception flags |  | Forwarding |
           |   +---------+----------+                 +---------+----------+  +------+-----+
           |             |  Wakeup (CAM) & Select               ^                    |
           |   ==========|=== OUT-OF-ORDER ENGINE (M-wide) =====|====================|====
           |             v                                      | Complete           |
           |   +--------------------+    +-------------------+  | (mark ROB ready)   |
           |   | Physical Register  |--->| Functional Units  |--+                    |
           |   | File (PRF, >>Arch) |    | ALU | Mult | AGU  |<----------------------+
           |   +---------^----------+    +---------+---------+
           |             |                         |
           |             +--- Bypass / CDB --------+ (Broadcast dst_preg tag & result
           |                  (Wakes IQ entries)      directly to dependent Execute inputs)
           |
           |   ================= IN-ORDER BACK-END (W-wide) =========================
           |                                          | ROB Head Ready & No Exception
           |                                          v
           |                             +--------------------------+
           +-----------------------------|  Retire / Commit         |
             Flush younger ROB entries   |  1. Update Arch RAT      |
             on Branch Mispredict / Trap |  2. Free old overwritten |
                                         |     physical register    |
                                         |  3. Release Store to L1D |
                                         +--------------------------+
```

### 3.2 三大核心机制如何协同工作？

1. **寄存器重命名（Register Renaming: Frontend RAT + PRF）**：
   - 架构寄存器数量极少（如 ARM 仅 16 个通用寄存器），循环迭代反复写入同一个 `r0, r3, r4, r5`，制造了密集的 WAR 和 WAW 冲突。
   - 硬件内部配备容量大得多的**物理寄存器堆（PRF，现代核心通常达 180–500+ 个）**和一张**前端寄存器别名表（Frontend RAT）**。
   - 每条指令在 Rename 阶段执行两步原子操作：① 用当前 RAT 把**源架构寄存器**查表替换为**物理寄存器编号**（精确锁定 RAW 生产者）；② 为每个**目的架构寄存器**从空闲列表（Free List）分配一个**全新物理寄存器**，并立即更新 RAT，同时把被覆盖的“旧物理寄存器号”记录在 ROB 项中（供提交时安全回收）。
   - 结果：所有写入目标互不重叠，**WAR 与 WAW 虚假依赖在进入发射队列之前即被彻底消灭**！
2. **Tomasulo 动态调度（保留站 / 发射队列 IQ + 公共数据总线 CDB）**：
   - 重命名后的指令进入保留站 / 发射队列（Issue Queue），不再关心静态程序次序，只监听两个源物理寄存器标签的 **Ready 位**。
   - 每当某功能单元即将完成计算，其目的物理寄存器标签通过唤醒总线（经典论文中称为 **Common Data Bus, CDB**）向 IQ 内所有等待条目广播（CAM 内容寻址比对）。
   - 一旦某条指令的全部源操作数均变为 Ready，选择逻辑（Select Tree）在对应功能单元空闲时立即将其发射执行——这就是**硬件数据流引擎**。
3. **重排序缓冲区（Reorder Buffer, ROB）与精确异常（Precise Exceptions）**：
   - 指令在 Rename/Dispatch 时严格按程序顺序在环形队列 **ROB 尾部**申请槽位；执行完毕后仅将对应 ROB 项标记为 `Completed`（并记录是否触发除零、缺页或分支误预测），**并不立即修改对外可见的架构状态或向数据缓存写回 Store**。
   - 只有当指令推进到 **ROB 头部**且无异常时，才能按严格程序顺序 **Retire / Commit**：更新架构级 RAT（Arch RAT）、回收该架构寄存器此前绑定的旧物理寄存器，并允许 Store 写入内存层级。
   - **精确异常与投机回滚**：若某条乱序指令（例如晚于未完成 `mla` 的 `ldr`）触发缺页异常，它只是在自己的 ROB 项中置位异常标记，绝不立即触发陷阱；只有当它到达 ROB 头部（意味着此前全部老指令均已正常提交）时，处理器才清空其后所有更年轻的 ROB 项、用 Arch RAT 瞬间覆写回 Frontend RAT，并将控制权移交操作系统。若更老的分支发生误预测，该缺页指令甚至会在到达 ROB 头部前被直接冲刷，永远不会误报异常！

### 3.3 逐周期 Tomasulo + ROB + 寄存器重命名执行追踪表

下面我们直接追踪课件贯穿案例 ARM `poly()` 循环的**连续两轮迭代（$j=0$ 与 $j=1$，共 10 条动态指令）**在 Slide 100 / Slide 103 超标量 OoO 机器上的完整逐周期生命周期。

**硬件参数（与 Slides 70, 100, 103 严格一致）**：
- 前端 Fetch/Decode/Rename：**2-wide 顺序**；后端 Commit：**2-wide 顺序**；执行引擎：**3-wide 乱序通用执行单元**（无结构冒险，完美前递与分支预测）；
- 执行延迟：`ldr = 2` 周期，`cmp = 1` 周期，`mla = 3` 周期，`mul = 2` 周期，`bne = 1` 周期（假设 `ldr r5, [r3], #4` 同步产生加载值与自增地址，分别写入两个目的物理寄存器）。

**初始 RAT 状态（进入循环前）**：`r0->p0`, `r1->p1`, `r2->p2`, `r3->p3`, `r4->p4`, `r5->p5`, `NZCV->pf0`。

| ROB# | 迭代 | 原始 ARM 指令 | 重命名后微操作（RAT 映射） | 破除的虚假依赖 / 保留的真依赖 | F&D / Rename | Execute 周期 | 完成 / CDB 广播 | In-Order Commit |
| :---: | :---: | :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| **#0** | $j=0$ | `ldr r5, [r3], #4` | `p6 <- Mem[p3]; p7 <- p3+4` (`r5->p6, r3->p7`) | 读初始 `p3` | C1 | **C2–C3** | C3 末 | **C4** |
| **#1** | $j=0$ | `cmp r1, r3` | `pf1 <- cmp(p1, p7)` (`NZCV->pf1`) | RAW: 等 #0 的 `p7` | C1 | **C4** | C4 末 | **C5** |
| **#2** | $j=0$ | `mla r0, r4, r5, r0` | `p8 <- p4 * p6 + p0` (`r0->p8`) | RAW: 等 #0 的 `p6`（读旧 `p4, p0`） | C2 | **C4–C6** | C6 末 | **C7** |
| **#3** | $j=0$ | `mul r4, r2, r4` | `p9 <- p2 * p4` (`r4->p9`) | **破除与 #2 在 `r4` 上的 WAR！** 无需等 #2，提前乱序执行 | C2 | **C3–C4**（乱序！） | C4 末 | **C7**（在 ROB 等 #2） |
| **#4** | $j=0$ | `bne .L3` | `branch(pf1)`（投机预测 Taken） | RAW: 等 #1 的 `pf1` | C3 | **C5** | C5 末 | **C8**（等 #2,#3） |
| **#5** | $j=1$ | `ldr r5, [r3], #4` | `p10 <- Mem[p7]; p11 <- p7+4` (`r5->p10, r3->p11`) | RAW: 等 #0 的 `p7`；**破除与 #2 在 `r5` 的 WAR 及与 #0 在 `r5/r3` 的 WAW** | C3 | **C5–C6**（C4 执行槽满） | C6 末 | **C8** |
| **#6** | $j=1$ | `cmp r1, r3` | `pf2 <- cmp(p1, p11)` (`NZCV->pf2`) | RAW: 等 #5 的 `p11`；**破除与 #4/#1 在 `NZCV` 的 WAR/WAW** | C4 | **C7** | C7 末 | **C9** |
| **#7** | $j=1$ | `mla r0, r4, r5, r0` | `p12 <- p9 * p10 + p8` (`r0->p12`) | RAW: 等 #3(`p9`), #5(`p10`), **#2(`p8`关键路径)** | C4 | **C7–C9** | C9 末 | **C10** |
| **#8** | $j=1$ | `mul r4, r2, r4` | `p13 <- p2 * p9` (`r4->p13`) | RAW: 等 #3(`p9`)；**破除与 #7 在 `r4` 的 WAR 及与 #3 的 WAW** | C5 | **C6–C7**（乱序！） | C7 末 | **C10**（在 ROB 等 #7） |
| **#9** | $j=1$ | `bne .L3` | `branch(pf2)`（投机预测 Taken） | RAW: 等 #6 的 `pf2` | C5 | **C8** | C8 末 | **C11** |

仔细观察这张追踪表中的**三个教科书级微架构现象**（与下方 Slide 100 和 Slide 103 的图像逐拍吻合）：

1. **乱序发射打破 WAR**：`ROB#3`（`mul_0`）在第 3 周期便启动执行并写入新物理寄存器 `p9`，此时更老的 `ROB#2`（`mla_0`）甚至还没开始读取 `r4`（它在第 4 周期才开始读旧物理寄存器 `p4`）！没有寄存器重命名，这是绝对非法的。
2. **跨迭代并行打破 WAW**：`ROB#5`（`ldr_1`）在第 5–6 周期写入 `p10/p11`（对应 `r5/r3`），`ROB#8`（`mul_1`）在第 6–7 周期写入 `p13`（对应 `r4`），而此时第 0 轮的 `ROB#2`、`ROB#3` 尚未提交！物理寄存器堆同时保存着不同迭代中同一架构寄存器的多个历史版本。
3. **ROB 强制顺序提交与吞吐恢复**：`ROB#3`（C4 末完成）和 `ROB#4`（C5 末完成）虽然早已算完，却在 C5–C6 周期静静停留在 ROB 中等待更老的 `ROB#2`（`mla_0`，C6 末完成）。一旦 `ROB#2` 完成，2-wide 提交端口在 C7 周期一口气退休 `(#2, #3)`，C8 周期退休 `(#4, #5)`，随后第 1 轮 `bne_1`（#9）在 C11 退休——相邻两轮提交间隔恰好 $11 - 8 = \mathbf{3}$ **周期/迭代**！

![Slide 100：超标量乱序执行多项式求值两轮迭代（红/黄）的流水线与真数据依赖（RAW）映射图——前端 2-wide 顺序取指译码，后端在 3 条执行通道上依据 r3/r4/r5/r0 依赖边动态乱序发射执行](/assets/images/02_ilp_s100.png)

![Slide 103：超标量乱序执行多项式求值的稳态执行全貌——2-wide 顺序前端与 2-wide 顺序提交将乱序执行引擎封装其中，稳态吞吐达到每 3 周期完成 1 次循环迭代（IPC = 5/3），追平 mla 延迟下界](/assets/images/02_ilp_s103.png)

---

## 四、现代 OoO 性能双界心智模型：延迟下界 vs. 吞吐下界

Slide 107 给出了每位高性能计算工程师都必须刻在脑中的核心分析工具：**在现代超标量乱序 CPU 上，一个紧凑循环（在缓存命中、分支可预测前提下）的每轮迭代周期数 $T_{\text{iter}}$，可以极高精度地由两个理论下界的最大值近似**：

$$T_{\text{iter}} \ge \max\!\Big(\underbrace{T_{\text{latency}}}_{\text{延迟下界}},\;\; \underbrace{T_{\text{throughput}}}_{\text{吞吐下界}}\Big)$$

### 4.1 延迟下界（Latency Bound）：数据流图中的循环携带关键路径

若循环体内存在跨迭代的真数据依赖环（Loop-Carried RAW Cycle）$C$，环上各操作的总延迟为 $\sum_{op \in C} L(op)$，该环跨越的迭代距离为 $D(C)$（通常为 $1$ 轮），则延迟下界为所有环中比值的最大者：

$$T_{\text{latency}} = \max_{C \in \text{RAW Cycles}} \frac{\sum_{op \in C} L(op)}{D(C)}$$

在 `poly()` 循环的理想数据流图（Slide 78）中，恰好存在 **3 条跨迭代依赖环**：
1. 指针自增环（`r3`）：`ldr` $\to$ 下轮 `ldr`，延迟 $2 / 1 = 2$ 周期/迭代；
2. 幂次递推环（`r4`）：`mul` $\to$ 下轮 `mul`，延迟 $2 / 1 = 2$ 周期/迭代；
3. 累加求值环（`r0`）：`mla` $\to$ 下轮 `mla`，延迟 $3 / 1 = \mathbf{3}$ **周期/迭代**。

三者取最大值得 $T_{\text{latency}} = 3\text{ cycles/iter}$，对应最高理论 $\text{IPC} = 5 / 3 \approx 1.67$。

![Slide 78：多项式求值循环的理想数据流执行时序图（第 1–16 周期）——在无限执行单元与完美调度下，跨迭代的 ldr（2 周期）、mul（2 周期）、cmp（1 周期）、bne（1 周期）并行展开，唯一串行瓶颈为每次迭代 3 周期的 mla 累加依赖链](/assets/images/02_ilp_s78.png)

### 4.2 吞吐下界（Throughput Bound）：专用执行端口的结构冒险

真实 CPU 的执行端口是专用化的（整数 ALU、乘法/FMA 单元、Load/Store 端口各自独立）。设每轮迭代需要类型 $u$ 的指令数为 $N_u$，处理器对类型 $u$ 的有效发射吞吐率为 $R_u$（单位：条/周期；若端口为非流水化且单次占用 $C_u$ 周期，则其消耗周期为 $\sum C_u$），则：

$$T_{\text{throughput}} = \max_{u \in \text{Ports}} \frac{N_u}{R_u}$$

对比本讲的两个配置（Slide 103 vs. Slide 105）：
- **Slide 103（3 个通用执行端口，无结构冒险）**：每轮总计 5 条指令、总执行占槽 $2 + 1 + 3 + 2 + 1 = 9$ 端口·周期，3 端口均摊 $T_{\text{throughput}} = 9 / 3 = 3$ 周期/迭代，与 $T_{\text{latency}} = 3$ 恰好打平，实测 **3 周期/迭代**。
- **Slide 105（1 Mem + 1 Int + 1 非流水化 Mult 端口）**：
  - Mem 端口：$1 \times \text{ldr}(2\text{ cyc}) = 2$ 周期/迭代；
  - Int 端口：$1 \times \text{cmp}(1\text{ cyc}) + 1 \times \text{bne}(1\text{ cyc}) = 2$ 周期/迭代；
  - Mult 端口：$1 \times \text{mla}(3\text{ cyc}) + 1 \times \text{mul}(2\text{ cyc}) = \mathbf{5}$ **周期/迭代**！
  - 于是 $T_{\text{iter}} \ge \max(3, 5) = 5$ 周期/迭代，程序由 Latency-Bound 剧烈退化为 **Throughput-Bound（结构冒险主导）**！

<div class="callout" markdown="1">
**工程调优直觉：先判断 Bound，再动刀！**

- 若程序是 **Latency-Bound**（如 Slide 78 / 103 卡在 `mla` 的 3 周期 `r0` 累加链）：增加更多执行端口或编译器重排指令毫无用处！必须通过**循环展开 + 多路独立累加器（Multiple Accumulators）**打破单条 RAW 依赖环，把环长分散到多条并行链上。
- 若程序是 **Throughput-Bound**（如 Slide 105 卡在单个乘法端口）：多路累加器不会减少乘法总数，反而要靠**减少冗余指令（强度削减）、利用 SIMD 向量化（一次处理 4/8/16 个元素）或改写算法（如 Horner 法则减少乘法次数）**来降低瓶颈端口的总操作数。
</div>

---

## 五、ILP 扩展墙：为何宽发射乱序核（$>6\text{–}8$ Wide）撞上 $O(W^2)$ 面积与功耗墙？

既然 2-wide / 4-wide OoO 如此强大，为什么不直接造一个 16-wide 或 32-wide 的超级单核？Slide 109–112 揭示了硬件微架构中无情的**二次方（乃至三次方）复杂度墙**。

设处理器发射宽度为 $W$，为填满宽度为 $W$、深度为 $D$ 的流水线，在途指令窗口（发射队列 IQ / ROB 容量）$N_{\text{win}}$ 至少需与 $W \cdot D$ 同阶增长。逐一审视 OoO 核心内部每个关键硬件模块随 $W$ 的扩展复杂度：

| 微架构核心模块 | 硬件操作本质 | 面积 / 比较器 / 连线复杂度 | 延迟与功耗瓶颈机制 |
| :--- | :--- | :---: | :--- |
| **同周期依赖检查与重命名（Rename Logic）** | 对同拍进入的 $W$ 条指令的源/目的寄存器两两比对，解决组内 RAW 覆盖并更新 RAT | **$O(W^2)$** | 每条指令需与同拍更老指令比较（约 $2\binom{W}{2}$ 个比较器），且 RAT 读写端口数 $\propto W$，多端口 SRAM 单元面积按端口数平方 $\propto W^2$ 膨胀 |
| **发射队列唤醒逻辑（Wakeup CAM）** | 每周期向 $N_{\text{IQ}}$ 个等待条目广播 $W$ 个完成标签，每个条目有 2 个源操作数需比对 | **$O(N_{\text{IQ}} \cdot W) \sim O(W^2 \text{–} W^3)$** | 内容寻址存储器（CAM）每周期全阵列放电比较，驱动长广播总线的 RC 延迟与动态能耗急剧恶化，是 OoO 核心头号“热点（Hotspot）” |
| **物理寄存器堆（PRF）** | 同时向 $W$ 条发射指令提供 $2W$ 个读操作数，并接收 $W$ 个写回结果 | **$O(N_{\text{PRF}} \cdot W^2)$** | 多端口 SRAM 单元的字线/位线面积与端口总数平方成正比（$(3W)^2 = 9W^2$），单次访问延迟迅速超过单个时钟周期 |
| **前递 / 旁路交叉开关（Bypass Network）** | 将 $W$ 个执行单元的输出结果全互连送往 $W$ 个执行单元的 $2W$ 个输入端 | **$O(W^2)$** | 需 $2W$ 个 $W$-to-$1$ 宽位（64-bit）多路复用器与长跨距金属布线，线延迟直接决定核内最高主频上限 |
| **访存歧义消解（LSQ Store-to-Load Forwarding）** | 每条 Load 需与更老的在途 Store 地址进行全相联比对，确保不违反内存序 | **$O(N_{\text{SQ}} \cdot W_{\text{mem}})$** | 全相联地址比较器与字节级前递掩码电路能耗极高，严重限制单核每周期访存并发度 |

与此同时，**程序侧的收益却呈边际递减**：
- 通用整数程序的基本块（Basic Block）平均仅 4–7 条指令，这意味着想要凑齐 16 条独立指令，前端必须连续跨越 3–4 个条件分支进行深度投机；只要其中任意一个分支预测失败（设单次准确率 $95\%$，连续 4 个全对的概率仅 $0.95^4 \approx 81.5\%$），庞大窗口中后续几十上百条指令的功劳与电量便瞬间付诸东流！
- 正如 Slide 111 所总结的经验规律（亦印证了经典 Wall 1991 ILP 上限研究）：**即便假设完美调度，超过 6–8 宽度的超标量发射对绝大多数串行程序几乎不再产生显著加速，而硬件面积与功耗却按 $O(W^2)$ 爆炸式上升**。

这就是计算机体系结构历史上最著名的转折点（Slide 112）：**用 4 倍面积造 1 个更宽的单核，性能也许只提升 $1.4\times$（Pollack 法则：$\text{Perf} \propto \sqrt{\text{Area}}$）；而用同样面积复制 4 个稍简化的独立核心，理论峰值吞吐直接翻 $4\times$！** 硬件能效逼迫全行业转向多核与众核（GPU），并把挖掘并行性的接力棒交给了并行算法与系统软件开发者。

---

## 六、深度推导与自测实战

{% details 练习 1：分支预测失误与深流水线的定量反噬（含完整推导） %}

**题目**：考虑两款同为 **4-wide 超标量**（$\text{CPI}_{\text{ideal}} = 0.25$）的乱序处理器：
- **架构 A**：14 级流水线（分支误预测惩罚 $D_A = 14$ 周期），主频 $f_A = 3.0\text{ GHz}$；
- **架构 B**：28 级超深流水线（分支误预测惩罚 $D_B = 28$ 周期），因每级逻辑更浅，主频提升至 $f_B = 4.2\text{ GHz}$。

某程序分支指令占比 $f_{\text{br}} = 0.20$，忽略缓存缺失与其他停顿，仅考虑分支误预测惩罚 $\text{CPI} = \text{CPI}_{\text{ideal}} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}$。

1. 当分支预测准确率为 $98\%$（$p_{\text{miss}} = 0.02$）时，分别计算 A 与 B 的有效 IPC 与实际指令吞吐率（GIPS = $\text{IPC} \times f$），哪款更快？
2. 当程序面临难以预测的随机数据分支（准确率降至 $85\%$，$p_{\text{miss}} = 0.15$）时，重新比较二者的 GIPS。
3. 求出架构 B 反被架构 A 反超的临界误预测率 $p_{\text{miss}}^*$。

---

**完整推导解答**：

1. **当 $p_{\text{miss}} = 0.02$（98% 准确率）时**：
   - 架构 A：
     $$\text{CPI}_A = 0.25 + 0.20 \times 0.02 \times 14 = 0.25 + 0.056 = 0.306 \implies \text{IPC}_A = \frac{1}{0.306} \approx 3.268$$
     $$\text{GIPS}_A = 3.268 \times 3.0 \approx \mathbf{9.80\text{ GIPS}}$$
   - 架构 B：
     $$\text{CPI}_B = 0.25 + 0.20 \times 0.02 \times 28 = 0.25 + 0.112 = 0.362 \implies \text{IPC}_B = \frac{1}{0.362} \approx 2.762$$
     $$\text{GIPS}_B = 2.762 \times 4.2 \approx \mathbf{11.60\text{ GIPS}}$$
   - 此时 B 依靠高主频领先 A 约 $18.4\%$。

2. **当 $p_{\text{miss}} = 0.15$（85% 准确率）时**：
   - 架构 A：
     $$\text{CPI}_A = 0.25 + 0.20 \times 0.15 \times 14 = 0.25 + 0.42 = 0.67 \implies \text{IPC}_A \approx 1.493,\quad \text{GIPS}_A = 1.493 \times 3.0 \approx \mathbf{4.48\text{ GIPS}}$$
   - 架构 B：
     $$\text{CPI}_B = 0.25 + 0.20 \times 0.15 \times 28 = 0.25 + 0.84 = 1.09 \implies \text{IPC}_B \approx 0.917,\quad \text{GIPS}_B = 0.917 \times 4.2 \approx \mathbf{3.85\text{ GIPS}}$$
   - 尽管 B 主频高出 $40\%$，实际吞吐却反被 A 超越 $16.4\%$！超深流水线的高主频红利被翻倍的冲刷惩罚彻底反噬。

3. **临界误预测率 $p_{\text{miss}}^*$**：令 $\text{GIPS}_A = \text{GIPS}_B$，即 $\frac{f_A}{\text{CPI}_A} = \frac{f_B}{\text{CPI}_B}$：
   $$\frac{3.0}{0.25 + 2.8 p} = \frac{4.2}{0.25 + 5.6 p} \implies 3.0(0.25 + 5.6p) = 4.2(0.25 + 2.8p)$$
   $$0.75 + 16.8p = 1.05 + 11.76p \implies 5.04p = 0.30 \implies p_{\text{miss}}^* \approx \mathbf{5.95\%}$$
   只要分支预测准确率低于 $94.05\%$，28 级高主频流水线就会全面败给 14 级中深度流水线——这正是 Intel 放弃 31 级 NetBurst（Pentium 4）回归 14 级 Core 微架构的核心数学原因之一。

{% enddetails %}

{% details 练习 2：寄存器重命名与 ROB 精确异常机制手写演练 %}

**题目**：考虑下面这段含多种数据冒险及潜在异常的指令序列（初始 RAT 映射：`r1->p1, r2->p2, r3->p3, r4->p4`，空闲物理寄存器列表依次为 `p5, p6, p7, p8`）：

```arm
I1: div  r1, r2, r3     ; 延迟 12 周期，设 r3 == 0 会在执行完毕时触发除零异常
I2: add  r4, r1, r2     ; 延迟 1 周期
I3: mul  r2, r3, r4     ; 延迟 3 周期（注意：此处先读的是 I2 写后的 r4）
I4: sub  r1, r3, r4     ; 延迟 1 周期
I5: add  r3, r3, #1     ; 延迟 1 周期（无任何 RAW 依赖前 4 条指令）
```

1. 指出 `I1`–`I5` 之间全部的 RAW、WAR、WAW 依赖关系。
2. 写出经过 Rename 阶段后的物理寄存器版本指令流，以及最终的 Frontend RAT 状态与每条指令在 ROB 中记录的“待释放旧物理寄存器”。
3. 说明在 OoO 机器上：`I5` 在第 2 周期就完成了计算，而 `I1` 直到第 13 周期才发现除零异常。ROB 与双 RAT（Frontend RAT + Architectural RAT）如何保证程序呈现**精确异常**（即操作系统接管时 `r3` 仍是旧值，且 `I2`–`I5` 仿佛从未执行）？

---

**完整推导解答**：

1. **依赖关系分类**：
   - **RAW（真依赖）**：`I1 -> I2`（经 `r1`）；`I2 -> I3`（经 `r4`）；`I2 -> I4`（经 `r4`）。
   - **WAR（反依赖）**：`I1 -> I3`（`I1` 读 `r2`，`I3` 写 `r2`）；`I2 -> I3`（`I2` 读 `r2`，`I3` 写 `r2`）；`I1/I3/I4 -> I5`（`I1/I3/I4` 读 `r3`，`I5` 写 `r3`）。
   - **WAW（输出依赖）**：`I1 -> I4`（同写 `r1`）。

2. **寄存器重命名结果与 ROB 旧寄存器追踪**：

   | ROB# | 原指令 | 重命名后微操作 | 分配新 preg | RAT 更新 | ROB 记录的 old preg（提交时回收） |
   | :---: | :--- | :--- | :---: | :---: | :---: |
   | #0 | `I1: div r1, r2, r3` | `div p5, p2, p3` | `p5` | `r1 -> p5` | `p1` |
   | #1 | `I2: add r4, r1, r2` | `add p6, p5, p2` | `p6` | `r4 -> p6` | `p4` |
   | #2 | `I3: mul r2, r3, r4` | `mul p7, p3, p6` | `p7` | `r2 -> p7` | `p2` |
   | #3 | `I4: sub r1, r3, r4` | `sub p8, p3, p6` | `p8` | `r1 -> p8` | `p5` |
   | #4 | `I5: add r3, r3, #1` | `add p9, p3, #1` | `p9` | `r3 -> p9` | `p3` |

   （注：假设空闲列表续有 `p9`。）可见 `I5` 写入全新的 `p9`，既不影响 `I1/I3/I4` 读取旧 `p3`（WAR 消除），也不受 `I1` 阻塞，因此可以在第 2 周期立即乱序执行完毕；`I4` 写入 `p8`，与 `I1` 写入 `p5` 互不覆盖（WAW 消除）。

3. **ROB 精确异常恢复过程**：
   - 第 2 周期末，`I5` 将结果写入物理寄存器 `p9`，并在 `ROB#4` 标记 `Completed = 1`。但因为 `ROB#0`（`I1`）仍位于 ROB 头部且尚未完成，`I5` **不能提交**，架构级 `Arch RAT` 此时仍保持初始映射 `{r1->p1, r2->p2, r3->p3, r4->p4}`，旧物理寄存器 `p3` 未被覆盖也未被释放。
   - 第 13 周期末，`I1` 完成除法检测到除零，在 `ROB#0` 置位 `Exception = DIV_ZERO`。
   - 第 14 周期，`ROB#0` 处于队列头部且带有异常标记，提交级触发**精确异常冲刷**：
     1. 取消 `ROB#0` 及其后全部年轻条目（`#1–#4`），释放它们投机分配的物理寄存器 `p5, p6, p7, p8, p9` 归还 Free List；
     2. 将当前完全干净的 `Arch RAT`（`{r1->p1, r2->p2, r3->p3, r4->p4}`）整体拷贝覆盖 `Frontend RAT`；
     3. 将 `PC` 重定向至操作系统的除零异常处理入口。
   - 操作系统读取到的 `r1, r2, r3, r4` 仍严格停留在 `I1` 执行之前的状态（`p1, p2, p3, p4`），完美实现精确异常。

{% enddetails %}

{% details 练习 3：多项式求值循环的双界诊断与软件破局（2 路展开 + Horner 法则） %}

**题目**：回到课件核心循环 `poly()`，假设我们拥有一台现代超标量 OoO 处理器，其执行端口配置如下：
- 1 个 **Load 端口**：支持流水化发射，每周期可发射 1 条 `ldr`（执行延迟 2 周期，吞吐 1 条/周期）；
- 2 个 **整数 ALU 端口**：支持 `cmp`、`bne`、`add`（延迟 1 周期，总吞吐 2 条/周期）；
- 1 个 **全流水化乘法/乘加端口（Pipelined Mult/MLA）**：每周期可发射 1 条 `mul` 或 `mla`（注意：虽然单条 `mul` 延迟 2 周期、`mla` 延迟 3 周期，但端口已全流水化，吞吐为 **1 条乘法类指令/周期**）。

1. 计算**原始 `poly()` 循环**在该处理器上的延迟下界 $T_{\text{latency}}$、吞吐下界 $T_{\text{throughput}}$ 与预计稳态每项周期数（Cycles Per Element, CPE）。指出它属于 Latency-Bound 还是 Throughput-Bound。
2. 若在 C 代码中采用 **2 路循环展开 + 双独立累加器（`val0`, `val1`）与双步幂次（`x2 = x * x`）**：
   ```c
   int x2 = x * x;
   int p0 = 1, p1 = x;
   int val0 = 0, val1 = 0;
   for (int j = 0; j < terms; j += 2) {
     val0 += coef[j] * p0;
     val1 += coef[j + 1] * p1;
     p0 *= x2;
     p1 *= x2;
   }
   return val0 + val1;
   ```
   重新计算展开后每轮迭代（处理 2 个元素）的 $T_{\text{latency}}$ 与 $T_{\text{throughput}}$，并换算为新的 **CPE（周期/元素）**。此时瓶颈转移到哪里了？
3. 若进一步改用 **Horner 法则**（从高次项向低次项迭代：`value = value * x + coef[j]`，每元素仅需 1 条 `ldr` + 1 条 `mla`，不再需要 `mul`），请比较单路 Horner 法则与 2 路拆分 Horner 法则（偶次项 + 奇次项并行）的 CPE！

---

**完整推导解答**：

1. **原始 `poly()` 循环（每迭代 1 元素）**：
   - **延迟下界**：3 条跨迭代 RAW 环分别为 `ldr`（2 周期）、`mul`（2 周期）、`mla`（3 周期）$\implies T_{\text{latency}} = \mathbf{3.0\text{ CPE}}$。
   - **吞吐下界**：
     - Load 端口：$1 / 1 = 1.0\text{ CPE}$；
     - Int 端口：$2 / 2 = 1.0\text{ CPE}$；
     - Pipelined Mult 端口：每元素含 1 条 `mla` + 1 条 `mul` 共 2 条乘法类指令 $\implies 2 / 1 = \mathbf{2.0\text{ CPE}}$。
   - **预计性能**：$\text{CPE} = \max(3.0, 2.0) = \mathbf{3.0\text{ CPE}}$，属于 **Latency-Bound**（卡在单条 `mla` 依赖链，全流水化乘法端口有 $33\%$ 空闲）。

2. **2 路循环展开 + 双累加器（每迭代 2 元素）**：
   - **延迟下界**（每迭代处理 2 个元素）：
     - `val0` 与 `val1` 是两条完全独立的 `mla` 累加链，各自跨 1 次展开迭代（即 2 个元素）耗时 3 周期 $\implies T_{\text{latency}} = 3 / 2 = \mathbf{1.5\text{ CPE}}$；
     - `p0` 与 `p1` 两条独立 `mul` 链各耗时 2 周期 $\implies 2 / 2 = 1.0\text{ CPE}$。
   - **吞吐下界**（每迭代处理 2 个元素）：
     - Load 端口：2 条 `ldr` / 1 端口 $= 2$ 周期/迭代 $= 1.0\text{ CPE}$；
     - Pipelined Mult 端口：2 条 `mla` + 2 条 `mul` = 4 条乘法类指令 / 1 端口 $= 4$ 周期/迭代 $= \mathbf{2.0\text{ CPE}}$！
   - **预计性能**：$\text{CPE} = \max(1.5, 2.0) = \mathbf{2.0\text{ CPE}}$（较原始版本提速 **$1.5\times$**）！此时瓶颈从 Latency-Bound 成功转为 **Multiplication Port Throughput-Bound**。

3. **Horner 法则的威力**：
   - **单路 Horner 法则**（`value = value * x + coef[j]`）：每元素只需 1 条 `mla`（彻底省去 `mul`！），故 Mult 吞吐下界骤降至 $1 / 1 = 1.0\text{ CPE}$；但单条 `mla` 依赖链仍有延迟下界 $3.0\text{ CPE}$，故单路 Horner 反而仍卡在 $\max(3.0, 1.0) = \mathbf{3.0\text{ CPE}}$（Latency-Bound）！
   - **3 路拆分 Horner 法则**（分别对 $j \equiv 0, 1, 2 \pmod 3$ 用步长 $x^3$ 并行做 3 条独立 Horner 链，最终合并 `v0 + v1*x + v2*x^2`）：
     - 延迟下界：3 周期 / 3 元素 $= \mathbf{1.0\text{ CPE}}$；
     - Load 吞吐下界：3 条 `ldr` / 3 元素 $= \mathbf{1.0\text{ CPE}}$；
     - Mult 吞吐下界：3 条 `mla` / 3 元素 $= \mathbf{1.0\text{ CPE}}$；
     - 最终实现 $\mathbf{1.0\text{ CPE}}$——较原始代码提速整整 **$3\times$**，同时打满延迟与全部执行端口吞吐上限！这正是将微架构双界模型反哺算法改写的最佳范例。

{% enddetails %}
