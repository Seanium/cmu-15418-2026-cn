本讲全面剖析现代多核处理器与虚拟化系统中的**虚拟内存**（Virtual Memory）子系统，系统覆盖四大核心主题：虚拟内存的基本抽象与页表机制、硬件对虚拟内存的支持（TLB、页表遍历与缓存交互）、缓解地址翻译延迟的微架构技术（多级基数页表、多级 TLB、页表遍历缓存、数据缓存复用与大页），以及多核环境下的**地址翻译一致性**（Translation Coherence / TLB Shootdown）与**系统虚拟机**（System Virtual Machines）带来的嵌套页表与硬件虚拟化扩展。

---

## 1. 课程导入与“地址翻译墙”（Slides 01–04）

### Slide 01 · 课程封面：第 19 讲 虚拟内存

![Slide 01：课程封面——第 19 讲 虚拟内存](/assets/slides/19_virtualmemory/slide-01.jpg)

- **课程名称**：Parallel Computer Architecture and Programming（并行计算机体系结构与编程）
- **课程编号与学期**：CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）
- **本讲主题**：第 19 讲——**虚拟内存**（Lecture 19: Virtual Memory）

### Slide 02 · 今日议程：全面解析虚拟内存

![Slide 02：今日议程——全面解析虚拟内存](/assets/slides/19_virtualmemory/slide-02.jpg)

**今日主题：全面了解虚拟内存（Today: All About Virtual Memory）**

- **虚拟内存子系统**（The virtual memory subsystem）涵盖以下四个核心部分：
  - **基础原理**（Fundamentals）
  - **硬件如何支持虚拟内存**（How hardware supports virtual memory）
  - **缓解地址翻译延迟的技术**（Techniques to alleviate address translation latency）
  - **地址翻译一致性**（Translation coherence）

### Slide 03 · 地址翻译墙（The Address Translation Wall）

![Slide 03：地址翻译墙——内存容量与 TLB 表项数的代际剪刀差](/assets/slides/19_virtualmemory/slide-03.jpg)

**地址翻译墙（The Address Translation Wall）**

- **图表解析**：纵轴为**相对容量**（Relative Capacity，范围 $1 \sim 10$），横轴为服务器处理器从第 1 代至第 5 代（`Gen 1` 至 `Gen 5`）的演进历程，对比了两条关键曲线：
  - **内存容量**（Memory Capacity，蓝色曲线）：从 `Gen 1` 的 $1\times$ 增长至 `Gen 2`–`Gen 4` 的 $2\times$（标注为 **数十 GB**，10s of GBs），随后在 `Gen 5` 急剧跃升至 $8\times$（标注为 **数百 GB**，100s of GBs）。
  - **TLB 表项数**（TLB Entries，橙色曲线）：在 `Gen 1`–`Gen 3` 始终停留在 $1\times$，`Gen 4` 仅小幅升至约 $1.3\times$，到 `Gen 5` 也只增长到 $2\times$（标注为 **2K–3K 个表项**，2-3K entries）。
- **核心启示**：物理内存容量呈指数级膨胀，而片上 TLB 容量受限于面积、功耗与极低访问延迟约束，增长极其缓慢。两者之间日益扩大的“剪刀差”导致单个 TLB 能够覆盖的物理内存比例急剧下降，由此形成了制约现代大内存系统性能的**地址翻译墙**。
- **图片来源**：Zhao 等人，*“Contiguitas: The Pursuit of Physical Memory Contiguity in Datacenters.”*，发表于 ISCA '23 会议论文集。

### Slide 04 · 真实世界数据中心中的虚拟内存开销

![Slide 04：真实世界数据中心负载中的页表遍历周期占比](/assets/slides/19_virtualmemory/slide-04.jpg)

**真实世界中的虚拟内存（Virtual memory in the real world）**

- **图表解析**：该堆叠柱状图展示了四类真实大规模数据中心生产负载——**Web**、**Cache A**、**Cache B** 与 **Ads**——在不同页面大小（`4KB`、`2MB`、`1GB`）配置下，**页表遍历周期占比**（Page Walk Cycles %，纵轴 $0\% \sim 20\%+$），其中蓝色柱体代表**数据访存引发的页表遍历**（Data），橙色柱体代表**取指引发的页表遍历**（Instructions）：
  - **Web**：使用 `4KB` 页时总开销接近 **19.3%**（其中指令约占 4.2%，数据约占 15.1%）；采用 `2MB` 大页后降至约 **16.8%**（指令约 2.1%）；进一步采用 `1GB` 巨页后可降至约 **10.4%**（指令约 1.8%）。
  - **Cache A**：`4KB` 页下总开销约 **18.6%**（指令约 5.4%）；`2MB` 页下仍高达约 **15.4%**（指令约 5.1%）。
  - **Cache B**：`4KB` 页下约 **12.6%**（指令约 2.2%）；`2MB` 页下可降至约 **9.2%**（指令约 1.9%）。
  - **Ads**：`4KB` 页下高达 **19.4%**（指令仅约 1.0%，几乎全由庞大数据工作集引发）；`2MB` 页下仍占约 **14.3%**。
- **核心启示**：在真实生产环境中，即便启用了 `2MB` 甚至 `1GB` 大页，处理器仍有 10%～20% 的宝贵执行周期消耗在纯地址翻译（页表遍历）上，虚拟内存子系统的优化直接关乎数据中心算力效率。
- **图片来源**：Zhao 等人，*“Contiguitas: The Pursuit of Physical Memory Contiguity in Datacenters.”*，发表于 ISCA '23 会议论文集。

---

## 2. 虚拟内存基础抽象与页表机制（Slides 05–14）

### Slide 05 · 引例：数组元素存放在内存何处？

![Slide 05：引例——数组元素存放在内存何处以及处理器如何定位](/assets/slides/19_virtualmemory/slide-05.jpg)

**引例（Example）**

- 考虑一段最基础的程序声明：

```c
int array[10];
```

- 两个根本性问题：
  - **一个数据值实际存放在内存的什么位置？**（Where does a value live in memory?）
  - **处理器如何找到它？**（How does the processor find it?）
- **图示说明**：左侧为**应用程序**（Application），右侧为底层**硬件**（Hardware），中间以一个箭头和问号（`?`）相连，引出软件逻辑视角与硬件物理存储之间的地址映射问题。

### Slide 06 · 物理寻址（Physical Addressing）

![Slide 06：物理寻址架构示意图](/assets/slides/19_virtualmemory/slide-06.jpg)

**物理寻址（Physical addressing）**

- **适用场景**：常见于嵌入式微控制器等“简单”系统（Found in "simple" systems like embedded microcontrollers）。
- **核心局限**：**可编程性受限**（Limited programmability）——程序员或编译器必须直接感知物理内存布局，难以安全高效地支持多进程隔离、内存超配与动态重定位。
- **图示说明**：处理器**核心**（Core）直接通过地址总线发出**物理地址**（Physical Address, PA），例如 `16`，直接定位到**主存**（Main Memory，地址空间范围为 $0, 1, \dots, M-1$）中对应的物理存储单元 `PA 16`。

### Slide 07 · 虚拟寻址（Virtual Addressing）

![Slide 07：虚拟寻址与 MMU 地址翻译示意图](/assets/slides/19_virtualmemory/slide-07.jpg)

**虚拟寻址（Virtual Addressing）**

- **普及程度**：应用于所有现代计算系统！包括服务器、笔记本电脑、智能手机和平板电脑（Found in all modern systems! Servers, laptops, phones, tablets）。
- **历史地位**：计算机科学中最伟大的思想之一（One of the great ideas in computer science）。
- **图示说明**：处理器**核心**（Core）发出的不再是物理地址，而是**虚拟地址**（Virtual Address, VA），例如 `1300`；该虚拟地址经由**内存管理单元**（MMU）翻译为对应的**物理地址**（Physical Address, PA）`16`，最终访问**主存**（Main Memory，范围 $0 \sim M-1$）中的物理单元 `PA 16`。
- **两大核心收益**：
  - **高效的内存利用**（Efficient memory usage）$\rightarrow$ 主存（DRAM）实质上只缓存虚拟地址空间中的活跃部分（DRAM caches part of the VA space）。
  - **极佳的可编程性**（Programmability）$\rightarrow$ 每个进程都独享一个独立且连续的线性地址空间（Each process gets a linear address space）。

### Slide 08 · 虚拟内存抽象：应用、操作系统与硬件的分工

![Slide 08：虚拟内存抽象的三层角色划分](/assets/slides/19_virtualmemory/slide-08.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **图示说明**：本页展示了支撑虚拟内存抽象的三层系统架构：
  - 左侧的**应用程序**（Application）操作并可见**虚拟地址**（Virtual Address, VA）；
  - 右侧的**硬件**（Hardware）底层面向**物理地址**（Physical Address, PA）工作；
  - 居中的**操作系统**（Operating System）作为桥梁，负责协调和管理虚拟地址与物理地址之间的抽象映射。

### Slide 09 · 虚拟内存抽象：系统层次的进一步展开

![Slide 09：虚拟内存抽象——聚焦操作系统页表与主存硬件](/assets/slides/19_virtualmemory/slide-09.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **图示演进说明**：作为动画过渡步骤，本页移除了上方的 VA/PA 气泡标注，并将中间的**操作系统**（Operating System）模块与右侧的**硬件**（Hardware）模块在视觉上放大展开，准备揭示操作系统内部维护的**页表**（Page Tables）以及硬件侧**主存**（Main Memory）的具体映射结构。

### Slide 10 · 虚拟内存抽象：页表将虚拟页映射至主存物理页

![Slide 10：页表将虚拟页 VA 1 映射至主存物理页 PA 4](/assets/slides/19_virtualmemory/slide-10.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **图示说明**：承接上一页的展开，系统架构具象化为三个核心实体：
  - 左侧：**应用程序**（Application）；
  - 中间：**页表**（Page Tables，由操作系统管理）；
  - 右侧：**主存**（Main Memory，物理内存空间）。
- **映射示例**：应用程序发起对虚拟页 `VA 1` 的访问，经由页表中存储的映射表项 `VA 1` $\rightarrow$ `PA 4`，最终准确索引并定位到主存中的物理页帧 `PA 4`。

### Slide 11 · 虚拟内存抽象：缺页异常（Page Fault）触发

![Slide 11：缺页异常触发——VA 8 未驻留主存而位于外部存储](/assets/slides/19_virtualmemory/slide-11.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **核心要点**：
  - 将物理地址空间划分为固定大小的**页**（Split the physical address space into pages）。
  - 使用**页表**以页为粒度记录虚拟地址到物理地址的映射关系（Use page tables to map virtual-to-physical mappings at page granularity）。
  - **缺页异常**（Page fault）：当目标页面不在主存中时 $\rightarrow$ 由操作系统负责调入该页面并更新对应的页表项（Page is not in memory $\rightarrow$ OS handled fetching the page and updated the entry）。
- **图示说明**：
  - `VA 1` 正常映射至主存中的 `PA 4`；
  - 当应用程序访问虚拟页 `VA 8` 时，其页表项中的物理页位置显示为无效（灰色叉号标记），说明其存在位已被清零；图中箭头指向位于**外部存储**（Storage，如磁盘或 SSD）中的数据页 `PA 1`。
  - 图注强调：**若存在位（Present bit）被清零 $\rightarrow$ 触发缺页异常（Page Fault）！**（If Present bit is cleared $\rightarrow$ Page Fault!）
- **页脚注释**：
  - **缺页异常的区分**：此处讨论的是**主缺页异常**（Major Page Fault，页面不在主存中，需要执行外存 I/O 调页）。而在**次缺页异常**（Minor Page Fault）中，目标页面实际上已经驻留在物理内存中，只是尚未映射到当前进程的虚拟地址空间中。这两类缺页异常均由操作系统负责处理。

### Slide 12 · 虚拟内存抽象：操作系统从外存调页入主存

![Slide 12：操作系统处理缺页——将页面从外部存储调入主存 PA 1](/assets/slides/19_virtualmemory/slide-12.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **核心要点**（同 Slide 11）：
  - 将物理地址空间划分为固定大小的页；
  - 使用页表以页为粒度建立虚拟到物理映射；
  - 缺页异常：目标页不在内存中 $\rightarrow$ 操作系统负责调取页面并更新页表项。
- **图示演进说明**：缺页异常陷入操作系统内核后，操作系统启动调页流程，将原先位于**外部存储**（Storage）中的目标页面数据读入**主存**（Main Memory）的空闲物理页帧 `PA 1` 中。此时主存内同时驻留了 `PA 1` 与 `PA 4`，图中箭头已由 `VA 8` 对应的表项改指主存中的 `PA 1`，紧接着操作系统将把新映射写入页表项。
- **页脚注释**：同 Slide 11（区分主缺页与次缺页，均由操作系统处理）。

### Slide 13 · 虚拟内存抽象：更新页表与页表项（PTE）结构

![Slide 13：更新页表映射并展示页表项基本结构](/assets/slides/19_virtualmemory/slide-13.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **核心要点**：
  - 将物理地址空间划分为页；
  - 使用页表在页粒度上完成虚拟到物理的映射；
  - 缺页异常：页面不在主存中 $\rightarrow$ 操作系统调取页面并更新页表项。
- **图示演进说明**：
  - 页表中 `VA 8` 对应的表项现已正式更新为有效映射 `VA 8` $\rightarrow$ `PA 1`（存在位置 `1`），应用程序重新执行访存指令即可命中主存中的 `PA 1`。
  - 下方展示了**页表项**（Page Table Entry, PTE）的抽象二元结构：由若干**状态与控制标志位**（Bits）以及目标**物理页号**（Physical Page Number, PPN）共同组成。

### Slide 14 · 虚拟内存抽象：x86-64 4 KB 页表项（PTE）各位定义详解

![Slide 14：Intel x86-64 架构中映射 4 KB 页面的页表项格式（Table 4-20）](/assets/slides/19_virtualmemory/slide-14.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）——x86-64 4 KB 页表项各位域定义**

本页在页表抽象图之上直接引用了 Intel 软件开发者手册中的 **Table 4-20：映射 4-KByte 页面的页表项格式**（Format of a Page-Table Entry that Maps a 4-KByte Page），完整列出了 64 位页表项（PTE）中每一个位域的硬件语义：

| 位位置（Bit Position） | 内容与硬件语义（Contents） |
| :--- | :--- |
| `0 (P)` | **存在位**（Present）：必须为 `1` 才能映射一个 4 KB 页面；为 `0` 时访问该页将触发缺页异常。 |
| `1 (R/W)` | **读/写权限位**（Read/write）：若为 `0`，则可能禁止对该表项所引用 4 KB 页面的写操作（参见手册第 4.6 节）。 |
| `2 (U/S)` | **用户/特权级位**（User/supervisor）：若为 `0`，则禁止用户态（User-mode）访问该表项所引用的 4 KB 页面（参见第 4.6 节）。 |
| `3 (PWT)` | **页级直写位**（Page-level write-through）：间接决定访问该 4 KB 页面所使用的内存缓存类型（参见第 4.9.2 节）。 |
| `4 (PCD)` | **页级禁用缓存位**（Page-level cache disable）：间接决定访问该 4 KB 页面所使用的内存类型（参见第 4.9.2 节）。 |
| `5 (A)` | **已访问位**（Accessed）：指示软件是否曾访问过该表项引用的 4 KB 页面，由硬件置位（参见第 4.8 节）。 |
| `6 (D)` | **脏位**（Dirty）：指示软件是否曾向该表项引用的 4 KB 页面执行过写操作，由硬件置位（参见第 4.8 节）。 |
| `7 (PAT)` | **页属性表位**（Page Attribute Table）：与 PWT/PCD 共同间接决定访问该 4 KB 页面的内存类型（参见第 4.9.2 节）。 |
| `8 (G)` | **全局页位**（Global）：当 `CR4.PGE = 1` 时，决定该地址翻译是否为全局有效（切换地址空间时可不刷新 TLB，参见第 4.10 节）；否则忽略。 |
| `11:9` | **忽略位**（Ignored）：硬件忽略，可供操作系统软件自由使用。 |
| `(M-1):12` | **物理页基址**：该表项所引用 4 KB 页面的物理地址高位（$M$ 为处理器支持的物理地址位宽，低 12 位为页内偏移）。 |
| `51:M` | **保留位**（Reserved）：必须为 `0`。 |
| `58:52` | **忽略位**（Ignored）：硬件忽略，可供操作系统软件使用。 |
| `62:59` | **保护密钥**（Protection key）：当 `CR4.PKE = 1` 或 `CR4.PKS = 1` 时，可控制该页面的访问权限（参见第 4.6.2 节）；否则不用于权限控制。 |
| `63 (XD)` | **禁止执行位**（Execute-disable）：当 `IA32_EFER.NXE = 1` 时，若该位为 `1`，则禁止从此表项控制的 4 KB 页面取指（防御代码注入攻击，参见第 4.6 节）；否则为保留位（必须为 `0`）。 |

---

## 3. 硬件对虚拟内存的支持：TLB、页表遍历与缓存交互（Slides 15–24）

### Slide 15 · 硬件中的虚拟内存概览

![Slide 15：硬件中的虚拟内存——接下来将讨论的三大主题](/assets/slides/19_virtualmemory/slide-15.jpg)

**硬件中的虚拟内存（Virtual Memory in Hardware）**

- 核心问题：**硬件如何支持虚拟内存？**（How hardware supports virtual memory?）
- 接下来将依次讨论三个核心微架构机制：
  - **TLB**（转译后备缓冲器，Translation Lookaside Buffer）
  - **页表遍历**（Page walks）
  - **与处理器缓存的交互**（Interaction with caches）

### Slide 16 · 虚拟内存抽象回顾：页表驻留于主存之中

![Slide 16：页表本身亦存放于主存之中](/assets/slides/19_virtualmemory/slide-16.jpg)

**虚拟内存抽象（Virtual Memory Abstraction）**

- **图示说明**：本页揭示了一个关键的硬件现实——此前逻辑上画在应用与主存之间的**页表**（Page Tables，包含 `VA 1 -> PA 4` 与 `VA 8 -> PA 1`），在物理上同样驻留在**主存**（Main Memory）中，与普通数据页 `PA 1`、`PA 4` 共享同一片物理内存。这意味着若没有专门的硬件加速结构，查询页表本身就需要访问昂贵的主存。

### Slide 17 · 如何查找地址翻译？局部性洞察

![Slide 17：如何在多级缓存与主存架构下高效查找地址翻译](/assets/slides/19_virtualmemory/slide-17.jpg)

**如何查找地址翻译？（How to Find Translations?）**

- **核心要点**：
  - 在每一次加载指令（Load）时都去主存获取地址翻译的代价极其高昂！（Fetching each translation on a load would be expensive!）
  - **局部性如何发挥作用？** 地址翻译以**页**（Pages）为单位覆盖大块地址范围，而处理器数据访问以**缓存行**（Cache lines）为操作粒度（How about locality? Translations cover pages but we operate on cache lines）。
  - **定量举例**：一条 4 KB 页面的翻译表项，足以覆盖 $\frac{4096\text{ B}}{64\text{ B}} = 64$ 个大小为 64 字节的连续缓存行！（E.g., 4KB translations $\rightarrow$ Enough for 64 cache lines of 64 bytes）。
- **图示说明**：在应用程序（Application）下方引入了处理器**核心**（Core，发出加载指令 `Issue LD VA 1`）以及三级数据缓存层级（`L1 Cache` $\leftrightarrow$ `L2 Cache` $\leftrightarrow$ `L3 Cache` $\leftrightarrow$ `Main Memory`）。此时尚无地址翻译缓存，核心面临每次 `LD VA 1` 都需先查主存页表的性能困境。

### Slide 18 · 转译后备缓冲器（TLB）与 TLB 缺失

![Slide 18：引入 TLB 缓存近期翻译以及 TLB Miss 示意图](/assets/slides/19_virtualmemory/slide-18.jpg)

**转译后备缓冲器（Translation Lookaside Buffer）**

- **核心要点**：
  - 每次加载都去主存获取翻译代价太高；
  - 利用局部性：地址翻译覆盖整个页面，而数据操作在缓存行粒度上进行；
  - 例如：4 KB 翻译项足以服务 64 个 64 字节缓存行；
  - **TLB** $\rightarrow$ **缓存近期使用过的地址翻译**（TLB $\rightarrow$ Caches recent translations）。
- **图示说明**：在核心旁边、L1 缓存下方新增了黄色的专用硬件缓存模块——**TLB**。当核心发出 `Issue LD VA 1` 时，紫色路径首先查询 TLB；由于此时 TLB 为空，尚未缓存 `VA 1` 的映射，触发了 **TLB 缺失**（`TLB Miss!`）。

### Slide 19 · 如何填充 TLB？页表遍历（Page Walk）

![Slide 19：TLB 缺失时触发页表遍历以填充 TLB](/assets/slides/19_virtualmemory/slide-19.jpg)

**如何填充 TLB？页表遍历（How to Fill the TLB? Page Walk）**

- **核心要点**（在 Slide 18 基础上新增第五条）：
  - 每次加载都取翻译开销过高；
  - 翻译覆盖页粒度而数据访存处于缓存行粒度，具有强局部性；
  - 4 KB 翻译项覆盖 64 个 64 B 缓存行；
  - TLB 缓存近期地址翻译；
  - **页表遍历**（Page walk）：当发生 TLB 缺失时，从内存中的页表读取对应表项（On a TLB miss fetch the entry from the page table）。
- **图示说明**：当 `Issue LD VA 1` 遭遇 `TLB Miss` 时，蓝色路径从 TLB 发出请求，穿过存储层次直达主存中的**页表**（Page Tables），读取 `VA1 | PA4` 这条映射记录并将其装入 TLB。图注概括：**TLB Miss $\rightarrow$ “页表遍历（Page Walk）” = 从页表中获取表项**。

### Slide 20 · TLB 命中（TLB Hit）与页粒度局部性覆盖

![Slide 20：TLB 命中直接获得 PA 4 并访问数据路径](/assets/slides/19_virtualmemory/slide-20.jpg)

**TLB 命中（TLB Hit）**

- **核心要点**（承接前五条基础要点）：
  - 每次加载都取翻译代价高昂；
  - 局部性源于翻译覆盖页面、访存操作缓存行；
  - 4 KB 翻译可服务 64 个 64 字节缓存行；
  - TLB 缓存近期翻译；
  - 页表遍历在 TLB 缺失时从页表读取表项。
- **图示说明**：此时 TLB 中已经缓存了 `VA1 | PA4` 映射项。当核心再次发出 `Issue LD VA 1` 时，紫色路径直接命中 TLB，迅速取得目标物理页号 `PA 4`，随后沿着 L1/L2/L3 缓存层级访问对应的物理数据（缓存缺失时最终抵达主存中的 `PA 4`），完全省去了访存页表的开销。
- **核心强调**：**TLB 能够提供极为可观的地址覆盖范围！它在页粒度（page granularity）上同时捕捉了空间局部性与时间局部性**（The TLB can provide substantial coverage! Both spatial and temporal locality at page granularity）。

### Slide 21 · TLB 与处理器缓存的交互：虚拟地址还是物理地址？

![Slide 21：虚拟地址空间与物理地址空间交界处的缓存寻址抉择](/assets/slides/19_virtualmemory/slide-21.jpg)

**TLB 与缓存的交互（TLB Interaction with Caches）**

- **图示说明**：图中用两条垂直虚线清晰地划分了地址空间的边界：
  - 左侧紫色虚线以左属于**虚拟地址空间**（Virtual Address Space）：包含应用程序与核心（发出 `Issue LD VA 1`）；
  - 右侧蓝色虚线以右属于**物理地址空间**（Physical Address Space）：包含主存（Main Memory，含 `PA 1`、`PA 4` 与页表）；
  - 夹在两条虚线之间的是 `L1 Cache`、`L2 Cache`、`L3 Cache` 与 `TLB`，图中多条箭头指向各缓存模块并提出关键设计问题：**缓存应当使用虚拟地址还是物理地址？**（Use Virtual or Physical addresses?）
- **两种路线的权衡**：
  - **若缓存使用物理地址** $\rightarrow$ 必须在查找缓存之前先完成地址翻译！（If cache uses physical addresses $\rightarrow$ Need to translate before cache lookup!）
  - **替代方案：使用虚拟地址标签（Tag）** $\rightarrow$ 会因**别名问题**（Aliasing，多个不同虚拟地址映射到同一物理地址）引入复杂性，硬件/软件必须追踪并刷新冲突表项（Alternative: use virtual address tag $\rightarrow$ Complications due to aliasing, need to track/flush conflicts）。

### Slide 22 · TLB 与 L1 缓存的交互细节：地址切分与查表数据通路

![Slide 22：TLB 与 L1 缓存协同工作的硬件位域切分与数据通路](/assets/slides/19_virtualmemory/slide-22.jpg)

**TLB 与缓存的交互（TLB Interaction with Caches）**

- **硬件数据通路详析**：
  1. **48 位虚拟地址**（Virtual Address，`Address A`）：高 36 位（`47 ... 12`）为**虚拟页号**（Virtual Page Number, VPN），低 12 位（`11 ... 0`）为**页内偏移**（Page Offset）。
  2. **TLB 查询**：用 `VPN` 查询 TLB（每个表项包含 `Valid`、`Dirty`、`Tag` 与 `Physical Page Number (PPN)` 四个字段）。当 `Tag` 匹配 `VPN A`（比较器 `=` 输出真）且 `Valid` 有效时，产生 **TLB 命中**（`TLB Hit`）信号，并读出对应的物理页号 `PPN X`。
  3. **物理地址拼接与再切分**：将 TLB 输出的 `PPN X` 与未经翻译、直接旁路传递下来的 `Page Offset` 拼接，组成完整的**物理地址**（Physical Address）。面向 L1 缓存，该物理地址被重新划分为四个字段：
     - **物理地址标签**（Physical Address Tag）
     - **缓存组索引**（Cache Index）
     - **块内偏移**（Block Offset）
     - **字节偏移**（Byte Offset）
  4. **L1 缓存查找**：使用 `Cache Index` 同时索引 L1 缓存的标签阵列（`Valid | Tag`）与数据阵列（`Data`），将读出的缓存标签与 `Physical Address Tag` 进行相等比较（`=`）并与 `Valid` 位相与，输出 **缓存命中**（`Cache Hit`）信号与最终所需数据（`Data`）。

### Slide 23 · TLB 与缓存的三种组织方式：VIPT、PIPT 与 VIVT

![Slide 23：VIPT 关键约束红圈标注以及与 PIPT、VIVT 的对比](/assets/slides/19_virtualmemory/slide-23.jpg)

**TLB 与缓存的交互（TLB Interaction with Caches）**

- **图示关键亮点**：在 Slide 22 相同的数据通路上，本页用一个醒目的**红圈**圈出了物理地址中的 `Cache Index` 区域——它完全落在 `Page Offset`（`bits 11 ... 0`）的范围之内，而 `Page Offset` 在地址翻译前后完全不变！
- **若缓存索引（Cache Index）完全取自页内偏移（Page Offset）**：
  - 这就是**虚拟索引、物理标签**（Virtually indexed physically tagged, **VIPT**）缓存；
  - **无需等待 TLB 翻译完成**（No need to wait for translation）即可利用页内偏移并行索引 L1 缓存的组（Set），等 TLB 产出 `PPN` 后再直接比对物理 Tag，彻底将 TLB 查表延迟隐藏在 L1 索引延迟之中；
  - **代价：对缓存容量存在上限约束！**（Limit on cache size!）具体而言，为保证索引位不超过页内偏移宽度（例如 4 KB 页对应 12 位偏移），单路容量满足 $\text{Cache Size} / \text{Associativity} \le \text{Page Size}$（例如 4 KB 页配合 8 路组相联时，L1 容量上限为 $8 \times 4\text{ KB} = 32\text{ KB}$）。
- **其他替代方案（Alternatives）**：
  - **物理索引、物理标签**（Physically indexed physically tagged, **PIPT**）：**在 TLB 翻译完成前无法开始访问缓存！**（Cannot access cache before TLB!）延迟较高，通常用于 L2/L3 缓存。
  - **虚拟索引、虚拟标签**（Virtually indexed virtually tagged, **VIVT**）：存在**同义词/别名问题**（Synonyms!），即不同虚拟地址指向同一物理地址时会导致缓存中出现多份不一致副本，且进程切换时往往需要清空缓存或附加地址空间标识符（ASID）。

### Slide 24 · TLB 命中与缓存访问路径小结

![Slide 24：TLB 命中与缓存层次访问路径回顾](/assets/slides/19_virtualmemory/slide-24.jpg)

**TLB 命中（TLB Hit）**

- **阶段性回顾**：本页以完整的 TLB 命中数据通路图总结硬件虚拟内存的基础闭环，作为过渡到下一章“多级页表结构与翻译延迟优化”的基准架构：
  - 每次加载都去主存获取地址翻译代价过高；
  - 利用页粒度与缓存行粒度之间的局部性差异；
  - 例如 4 KB 页翻译项足以服务 64 个 64 字节缓存行；
  - TLB 缓存近期使用过的地址翻译；
  - 页表遍历在 TLB 缺失时从主存页表中取回表项并填入 TLB，随后的 `Issue LD VA 1` 即可命中 TLB（`VA1 -> PA4`）并沿缓存层级快速获取物理页 `PA 4` 的数据。

---

## 4. 多级基数页表与降低地址翻译延迟的技术（Slides 25–39）

### Slide 25 · 页表结构与地址翻译延迟优化概览

![Slide 25：页表结构与降低地址翻译延迟的技术路线图](/assets/slides/19_virtualmemory/slide-25.jpg)

**页表与地址翻译延迟（Page Tables and Translation Latency）**

- **现代处理器的页表结构**（Page table structure of modern processors）
- **如何降低地址翻译延迟？**（How to reduce the address translation latency?）
  - **多级 TLB**（Multi-level TLBs）
  - **页表遍历缓存**（Page Walk Caches, PWC）
  - **在数据缓存中缓存地址翻译**（Caching translation in data caches）
  - **更大粒度的地址翻译**（Larger Translations，即大页 Huge Pages）

### Slide 26 · 多级基数页表引入：从扁平页表走向树状层次

![Slide 26：准备剖析主存中页表的内部组织——多级基数页表](/assets/slides/19_virtualmemory/slide-26.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **图示演进说明**：本页回到完整的核心—TLB—多级缓存—主存架构图，将视觉焦点引向主存右下方的浅蓝色**页表**（Page Tables）区域。此前我们一直把页表抽象为一张扁平的映射表，但在 64 位地址空间下扁平页表会消耗数百 GB 内存，因此现代处理器实际采用多级树状结构来组织页表。

### Slide 27 · x86-64 基数页表框架引出

![Slide 27：放大进入 x86-64 基数页表内部画布](/assets/slides/19_virtualmemory/slide-27.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **图示演进说明**：本页将 Slide 26 主存中的浅蓝色页表模块全屏放大，标题标注为 **x86-64 基数页表**（x86-64 Radix Page Tables），作为动画开场画布，准备在下一页逐步展开其四级树状查表结构。

### Slide 28 · x86-64 四级基数页表的位域切分与索引机制

![Slide 28：x86-64 四级基数页表位域切分与 CR3 逐级索引图解](/assets/slides/19_virtualmemory/slide-28.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心参数推导**：
  - 每张页表大小恰好为 **4 KB**，每个页表项占 **8 字节** $\rightarrow$ 每页可容纳 $\frac{4096}{8} = 512$ 个表项（Each page table is 4KB and each entry is 8 bytes $\rightarrow$ 512 entries per page）。
  - 由于 $512 = 2^9$，每一级查表需要 **9 位**索引（We need 9 bits for index）。
  - 基础页面大小为 **4 KB**（$2^{12}$ 字节） $\rightarrow$ 页内偏移占 **12 位**（Base page size 4KB $\rightarrow$ Page offset 12 bits）。
- **四级寻址数据通路（x86-64 Radix Page Tables）**：
  - 48 位虚拟地址（`Address A`）被精确切分为五段：`47 ... 39`（9 bits）、`38 ... 30`（9 bits）、`29 ... 21`（9 bits）、`20 ... 12`（9 bits）以及 `11 ... 0`（Page Offset，12 bits）。
  - 查表从处理器控制寄存器 `CR3` 保存的顶级页表物理基址出发：
    1. `CR3` 加上 `VA[47:39]` 偏移，索引 **PGD** 表得到 `pgd` 表项，指向下一级 PUD 表的物理基址；
    2. `pgd` 基址加上 `VA[38:30]` 偏移，索引 **PUD** 表得到 `pud` 表项，指向下一级 PMD 表的物理基址；
    3. `pud` 基址加上 `VA[29:21]` 偏移，索引 **PMD** 表得到 `pmd` 表项，指向最底层 PTE 表的物理基址；
    4. `pmd` 基址加上 `VA[20:12]` 偏移，索引 **PTE** 表得到最终页表项 `pte`，提取出物理页号并生成 **TLB 表项**（`TLB Entry`，如 `VA1 | PA4`）。
- **左下角术语图例**（注：原幻灯片左下角文字存在印刷笔误，将第二、三行的缩写均误印为 `PGD`，其准确全称与对应层级如下）：
  - **PGD**：页全局目录（Page Global Directory）
  - **PUD**：页上级目录（Page Upper Directory）
  - **PMD**：页中间目录（Page Middle Directory）
  - **PTE**：页表项（Page Table Entry）

### Slide 29 · 四级基数页表各级覆盖范围与稀疏地址空间动因

![Slide 29：四级基数页表各级覆盖空间（512GB / 1GB / 2MB / 4KB）及设计动因](/assets/slides/19_virtualmemory/slide-29.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心参数与结构**（承接 Slide 28）：每页 4 KB、每项 8 字节（512 项/页）、每级 9 位索引、4 KB 基础页对应 12 位页内偏移。
- **各级单表项覆盖的虚拟地址空间大小**（图中蓝色框底部新增标注）：
  - **PGD** 单表项覆盖：**512 GB**（$512 \times 1\text{ GB} = 2^{39}\text{ B}$）
  - **PUD** 单表项覆盖：**1 GB**（$512 \times 2\text{ MB} = 2^{30}\text{ B}$）
  - **PMD** 单表项覆盖：**2 MB**（$512 \times 4\text{ KB} = 2^{21}\text{ B}$）
  - **PTE** 单表项覆盖：**4 KB**（$2^{12}\text{ B}$）
- **为什么采用多级基数页表？（Why?）**：
  - **为了高效支持稀疏填充的虚拟地址空间**（sparsely populated address space），因为虚拟地址空间远大于实际物理地址空间（$\text{VA space} \gg \text{PA space}$）。若某段 512 GB 或 1 GB 虚拟区间未被进程使用，只需在高层目录中将对应表项置为空，完全无需为其分配下级子页表，极大节省页表内存占用。

### Slide 30 · 基数页表遍历演示（第 1 步）：读取 PGD 表项

![Slide 30：多级基数页表遍历第 1 步——TLB 缺失后读取 PGD 表项](/assets/slides/19_virtualmemory/slide-30.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心总结**：
  - **基数页表**（Radix page tables）：呈树状层次结构的页表（Tree hierarchy of page tables）。
  - **优势**（Benefit）：易于支持稀疏填充的地址空间（$\text{VA space} \gg \text{PA space}$）。
  - **缺陷**（Drawback）：页表遍历退化为一个串行的**指针追踪过程**（Page walk becomes a pointer chasing process）。
- **动画演示第 1 步**：当核心发出 `Issue LD VA 1` 并遭遇 `TLB Miss` 时，触发从基数页表读取表项的页表遍历（`TLB Miss -> "Page Walk" = Fetch entry from radix page table`）。蓝色请求路径首次访问主存中的**基数页表**（Radix Page Tables），放大高亮并读取第 1 级表项 `pgd`。

### Slide 31 · 基数页表遍历演示（第 2 步）：经 PGD 指针追踪至 PUD 表项

![Slide 31：多级基数页表遍历第 2 步——获得 pgd 后继续读取 pud](/assets/slides/19_virtualmemory/slide-31.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心总结**（同 Slide 30，缺陷处加强感叹号强调指针追踪代价）：
  - 基数页表是树状层次结构的页表；
  - 优势：易于支持稀疏地址空间（$\text{VA space} \gg \text{PA space}$）；
  - 缺陷：页表遍历成为串行的指针追踪过程！（Page walk becomes a pointer chasing process!）
- **动画演示第 2 步**：第 1 步取回的 `pgd` 表项已返回至核心侧（图中显示在 TLB/页表遍历器内），由于必须先拿到 `pgd` 中存放的物理基址才能计算出 `pud` 的内存地址，硬件被迫发起第 2 次串行访存，蓝色路径跨越缓存层级去主存中读取放大高亮的 `pud` 表项。

### Slide 32 · 基数页表遍历演示（第 3 步）：经 PUD 指针追踪至 PMD 表项

![Slide 32：多级基数页表遍历第 3 步——获得 pud 后继续读取 pmd](/assets/slides/19_virtualmemory/slide-32.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心总结**：同 Slide 31（树状页表支持稀疏空间，但页表遍历陷入指针追踪瓶颈）。
- **动画演示第 3 步**：第 2 步取回的 `pud` 到达页表遍历器后，硬件解析出下一级 PMD 表的基址，随即发起第 3 次串行访存请求，沿蓝色路径赴主存读取放大高亮的 `pmd` 表项。

### Slide 33 · 基数页表遍历演示（第 4 步）：经 PMD 指针追踪至 PTE 表项

![Slide 33：多级基数页表遍历第 4 步——获得 pmd 后最终读取 pte](/assets/slides/19_virtualmemory/slide-33.jpg)

**多级基数页表（Multi-level Radix Page Tables）**

- **核心总结**：同 Slide 31（凸显多级指针追踪的高延迟问题）。
- **动画演示第 4 步**：拿到 `pmd` 后，硬件发起第 4 次串行内存读取，从主存中获取最底层的叶子表项 `pte`。至此，仅仅为了完成一次普通加载指令 `LD VA 1` 的地址翻译，在最坏情况下就需要连续执行 **4 次存在严格数据依赖的主存访问**（再加上读取真正目标数据本身共 5 次主存访问），翻译延迟代价惊人。

### Slide 34 · 降低地址翻译开销的四大关键技术概览

![Slide 34：降低地址翻译开销的四大关键微架构技术](/assets/slides/19_virtualmemory/slide-34.jpg)

**降低地址翻译开销（Reducing Translation Overhead）**

- 核心问题：**如何降低地址翻译延迟？**（How to reduce the address translation latency?）
- 接下来将依次介绍四项核心优化技术（Techniques we will cover next）：
  - **多级 TLB**（Multi-level TLBs）
  - **页表遍历缓存**（Page Walk Caches, PWC）
  - **在数据缓存中缓存地址翻译**（Caching translation in data caches）
  - **更大粒度的地址翻译**（Larger Translations，即大页）

### Slide 35 · 多级 TLB（Multilevel TLBs）与 Intel i7 TLB 参数实例

![Slide 35：多级 TLB 架构及 Intel i7 真实 TLB 结构参数表](/assets/slides/19_virtualmemory/slide-35.jpg)

**多级 TLB（Multilevel TLBs）**

- **如何避免页表遍历的高昂开销？**（How to avoid the cost of page walks?）
  - **分离指令 TLB 与数据 TLB**（Separate Instruction and Data TLBs，即 L1 iTLB 与 L1 dTLB）；
  - **容量更大的二级 TLB** $\rightarrow$ 统一的 **L2 TLB**（指令与数据混合，mixed I+D）。
- **架构权衡与评估**：
  - **优势**（Benefit）：充分挖掘地址翻译在 TLB 层次中的局部性（Leverage locality in TLBs）；
  - **缺点**（Drawback）：增加额外的片上硬件面积与功耗（Extra hardware）；
  - **备注**（Note）：对具备良好访存局部性的工作负载极为有效（Very helpful for workloads with access locality）。
- **嵌入式参数表——Intel i7 TLB 结构实例**（Intel i7 TLB structures，注：原表列标题将 Data TLB 误印为 Data DLB）：

| 特性（Characteristic） | 指令 TLB（Instruction TLB） | 数据 TLB（Data TLB） | 二级 TLB（Second-level TLB） |
| :--- | :---: | :---: | :---: |
| **表项数量（Entries）** | 128 | 64 | 1536 |
| **相联度（Associativity）** | 8 路（8-way） | 4 路（4-way） | 12 路（12-way） |
| **替换策略（Replacement）** | 伪 LRU（Pseudo-LRU） | 伪 LRU（Pseudo-LRU） | 伪 LRU（Pseudo-LRU） |
| **访问延迟（Access latency）** | 1 周期（1 cycle） | 1 周期（1 cycle） | 8 周期（8 cycles） |
| **缺失惩罚（Miss）** | 9 周期（9 cycles） | 9 周期（9 cycles） | **数百周期**访问页表（Hundreds of cycles to access page table） |

### Slide 36 · 页表遍历缓存（Page Walk Cache, PWC）

![Slide 36：在 MMU 中引入页表遍历缓存（PWC）以缓存高层页表目录](/assets/slides/19_virtualmemory/slide-36.jpg)

**页表遍历缓存（Page Walk Cache）**

- **如何避免页表遍历的开销？**（在 Slide 35 基础上新增第三项技术）：
  - 分离指令与数据 TLB；
  - 更大容量的混合二级 TLB（L2 TLB, mixed I+D）；
  - **内存管理单元缓存**（Memory Management Unit Cache, MMU / PWC）$\rightarrow$ **利用高层页表目录的强局部性！**（Locality at higher levels!）
- **图示说明**：
  - 图中将 `L1 TLB`、`L2 TLB` 与新增的灰色模块 **PWC**（Page Walk Cache）共同纳入紫色的 **MMU** 区域内。
  - 三条深红色箭头从新要点直接指向主存基数页表中的前三级目录：**PGD（512GB）**、**PUD（1GB）** 与 **PMD（2MB）**，而不包含最底层的 `PTE（4KB）`。当发生 L2 TLB 缺失时，硬件先查 PWC；若命中 `PMD` 项，则直接跳过前 3 级遍历，只需 1 次访存读取 `PTE` 即可！
- **收益评估**：
  - **优势**（Benefit）：**大幅缩短页表遍历长度**（Shorten page walk）。
  - **原因**：基数树的上层节点覆盖极其庞大的虚拟地址空间（单个 PGD 覆盖 512 GB、PUD 覆盖 1 GB、PMD 覆盖 2 MB），因此呈现出极佳的时间与空间局部性，仅需很小的 PWC 容量即可获得极高命中率。

### Slide 37 · 在数据缓存中缓存页表翻译（Translations in Data Caches）

![Slide 37：将页表页缓存在 L2/L3 数据缓存中以避免昂贵的 DRAM 访问](/assets/slides/19_virtualmemory/slide-37.jpg)

**在数据缓存中缓存地址翻译（Translations in Data Caches）**

- **如何避免页表遍历的开销？**（新增第四项技术）：
  - 分离指令与数据 TLB；
  - 更大容量的混合 L2 TLB；
  - MMU 页表遍历缓存（PWC）$\rightarrow$ 利用高层目录局部性；
  - **在数据缓存中缓存页表翻译** $\rightarrow$ **避免昂贵的 DRAM 主存访问**（Cache translations in data caches $\rightarrow$ Avoid expensive DRAM accesses）。
- **图示说明**：由于页表本身也是普通的物理内存数据，硬件页表遍历器发起的页表读取请求无需绕过缓存直奔主存，而是直接走常规的片上缓存层次。图中清晰展示了 `L2 Cache` 内缓存在用的 `pgd`、`pud` 页表行，而容量更大的 `L3 Cache` 中则同时驻留了 `pgd`、`pud`、`pmd`、`pte` 各级页表数据。
- **收益评估**：
  - **优势**（Benefit）：借助大容量通用数据缓存的局部性来服务地址翻译（Leverage cache locality for translations）。
  - **适用价值**：当页表项的复用模式能够被容量大得多的 L2/L3 缓存捕获时极为有效 $\rightarrow$ 直接避免数百周期的片外 DRAM 访问。

### Slide 38 · 更大粒度的地址翻译：大页（Huge Pages）

![Slide 38：采用大页（Huge Pages）扩大单条 TLB 表项的内存覆盖范围](/assets/slides/19_virtualmemory/slide-38.jpg)

**更大粒度的地址翻译：大页（Larger Translations / Huge Pages）**

- **如何避免页表遍历的开销？**（新增第五项技术）：
  - 分离指令与数据 TLB；
  - 更大容量的混合 L2 TLB；
  - MMU 页表遍历缓存（PWC）；
  - 在数据缓存中缓存页表项；
  - **大页（Huge pages）** $\rightarrow$ **将一块更大尺寸的连续物理地址空间映射到对应的虚拟地址范围**（Map a larger PA to a VA range）。
- **图示说明**：对比前页，右侧主存（Main Memory）中的物理页块 `PA 1` 在视觉上显著加宽变厚，直观表现大页（例如 2 MB 或 1 GB 物理连续页块）远大于传统 4 KB 基础页（如 `PA 4`）。
- **收益评估**：
  - **优势**（Benefit）：**所需 TLB 表项更少、TLB 命中率更高**（Fewer TLB entries & higher hit rate）。
  - **核心价值**：显著缓解 TLB 容量压力；在相同的 TLB 硬件表项空间下，单条表项可提供大得多的地址“覆盖范围”（Same TLB space but larger "coverage" per entry——例如 1 条 2 MB 大页表项的覆盖范围等价于 512 条 4 KB 表项，1 条 1 GB 巨页表项等价于 262,144 条 4 KB 表项）。

### Slide 39 · 基数页表中的大页实现机制（4 KB / 2 MB / 1 GB）

![Slide 39：x86-64 四级基数页表天然支持 2 MB 与 1 GB 大页映射](/assets/slides/19_virtualmemory/slide-39.jpg)

**基数页表中的大页（Huge Pages with Radix Page Tables）**

- **图示解析**：本页重新聚焦 **x86-64 基数页表**（x86-64 Radix Page Tables）的四级结构及其各级覆盖粒度：`PGD`（`512GB`）、`PUD`（`1GB`）、`PMD`（`2MB`）、`PTE`（`4KB`）。
- **硬件实现原理**：
  - 基数页表树状结构天然支持在不同层级提前终止遍历（通过设置目录项中的 Page Size 标志位 `PS = 1`）：
    - **4 KB 基础页**：走完全部 4 级（`PGD` $\rightarrow$ `PUD` $\rightarrow$ `PMD` $\rightarrow$ `PTE`），低 12 位（`11 ... 0`）作为页内偏移；
    - **2 MB 大页**：在 **PMD** 层直接指向连续的 2 MB 物理页基址并终止遍历，省去 `PTE` 这一级（仅需 3 级遍历），低 21 位（`20 ... 0`）直接作为页内偏移；
    - **1 GB 巨页**：在 **PUD** 层直接指向连续的 1 GB 物理页基址并终止遍历，省去 `PMD` 和 `PTE` 两级（仅需 2 级遍历），低 30 位（`29 ... 0`）直接作为页内偏移。
  - 由此可见，大页不仅带来**更高的 TLB 覆盖率与命中率**，还能在 TLB 缺失时**缩短页表遍历深度**，可谓一举两得。

---

## 5. 多核环境下的地址翻译一致性与 TLB Shootdown（Slides 40–55）

### Slide 40 · 地址翻译一致性（Translation Coherence）的核心问题

![Slide 40：地址翻译一致性——操作系统与硬件的职责边界与跨核同步问题](/assets/slides/19_virtualmemory/slide-40.jpg)

**地址翻译一致性（Translation Coherence）**

- **以下操作究竟由操作系统（OS）还是硬件（HW）负责？**（OS or HW responsible for:）
  - 向 TLB 中加载翻译表项？（Loading the TLB with entries?）
  - 从 TLB 中移除翻译表项？（Removing entries from the TLB?）
  - 创建或更新页表？（Create/update page tables?）
- **核心挑战**：**如何在多个处理器核心的 TLB 之间维持翻译一致性？**（How to maintain coherence across TLBs?）

### Slide 41 · 硬件职责：页表遍历、TLB 填充与非一致性现状

![Slide 41：硬件在虚拟内存中的职责及 TLB 与缓存间无硬件一致性的现状](/assets/slides/19_virtualmemory/slide-41.jpg)

**硬件职责（Hardware Responsibilities）**

- **硬件负责完成以下工作**（Hardware is responsible for）：
  - 执行**页表遍历**并定位地址翻译 $\rightarrow$ 遇到错误时触发异常，例如缺页异常（Perform page walks and locate translations $\rightarrow$ Raise exception on error, e.g., Page fault）；
  - 填充 **TLB** 并在发生容量/映射冲突时替换旧的 TLB 表项（Load TLB and replace TLB entries due to conflicts）；
  - **但是，TLB 与数据缓存之间不存在硬件缓存一致性协议！**（But no cache coherence between TLBs and Caches）
  - **思考问题**：这会带来什么严重后果？如果某个内存页面的访问权限发生变更（例如从可写改为只读），会发生什么？（What are the implications? What if permissions of page change?）
- **图示说明**：在左侧系统软件栈中正式加入了紫色的**操作系统**（Operating System）层，位于应用程序（Application）与处理器核心（Core）之间。硬件自动维护核心、多级缓存、TLB 与主存基数页表之间的常规查表通路，但不会自动监听页表写入并同步失效其他核上的私有 TLB。

### Slide 42 · 操作系统职责：创建更新页表与维护跨核翻译一致性

![Slide 42：操作系统负责创建更新页表并维护跨 TLB 的翻译一致性](/assets/slides/19_virtualmemory/slide-42.jpg)

**操作系统职责（OS Responsibilities）**

- **操作系统负责完成以下工作**（OS is responsible for）：
  - **创建页表项** $\rightarrow$ 将物理内存映射到进程的虚拟地址空间（Creating page tables entries $\rightarrow$ Mapping of memory to the address space）；
  - **更新页表项** $\rightarrow$ 何时发生？包括权限变更、页面迁移、映射更新、换页调度等场景（Update page tables entries $\rightarrow$ When? Permissions, page movement, updates, paging...）；
  - **跨多个 TLB 维护地址翻译一致性！**（**Maintain translation coherence across TLBs!**）
- **图示说明**：一条长红色箭头从紫色的**操作系统**（Operating System）出发，直接指向主存中的**基数页表**（Radix Page Tables），表明页表项的写入与修改由操作系统软件执行；由于硬件不保证 TLB 与主存页表的自动一致性，操作系统必须在修改页表后主动介入协调所有可能缓存了陈旧映射的 TLB。

### Slide 43 · 如何传播页表变更？无缓存与无 TLB 的理想化模型

![Slide 43：假设没有缓存与 TLB 时页表变更的自然可见性](/assets/slides/19_virtualmemory/slide-43.jpg)

**如何传播页表变更？（How Propagate PT Changes?）**

- **图示说明**：考虑一个包含 `Core 0`、`Core 1`、`Core 2` 直至 `Core N` 的多核系统，假设**没有缓存也没有 TLB**（No Caches or TLBs），每个核心都直接连向共享主存（Main Memory）。图中红色箭头表示操作系统在主存基数页表中执行了一次变更——**将页面权限修改为只读**（Change permissions to read-only）。
- **核心分析**：
  - 在无缓存、无 TLB 的模型下，对共享内存中页表的更新可以立即被其他核心上的线程读取到（Updates to the page tables in shared memory could be read by other threads）；
  - **但这将会是一个极其缓慢的系统！为什么？**（But this would be a very slow system! Why?）因为每次指令的访存都必须付出多次片外主存延迟去串行遍历页表并读写数据，完全丧失了缓存与 TLB 带来的局部性加速。

### Slide 44 · 如何传播页表变更？多核私有 TLB 与 TLB Shootdown

![Slide 44：真实多核系统中的私有 TLB 架构与 TLB Shootdown 机制](/assets/slides/19_virtualmemory/slide-44.jpg)

**如何传播页表变更？（How Propagate PT Changes?）**

- **图示说明**：回到真实的现代多核处理器微架构——`Core 0` 至 `Core N` 各自拥有私有的 **TLB**（`TLB 0`、`TLB 1`、`TLB 2`、`TLB N`）、私有 `L1 $` 与私有 `L2 $`，并通过共享的末级缓存 `L3 $` 访问主存（Main Memory）。当操作系统将主存基数页表中某条 `pte` 的权限修改为只读（`Change permissions to read-only`）时，其他核心的私有 TLB 中可能仍然缓存着旧的“可写”映射副本。
- **解决方案——TLB Shootdown（TLB 击落 / 跨核 TLB 失效）**：
  - 由**操作系统主动介入**，强制刷新（Flush）所有相关核心 TLB 中的陈旧表项！（OS intervenes and flushes relevant entries from the TLBs!）

### Slide 45 · TLB Shootdown 的六步标准执行流程

![Slide 45：TLB Shootdown 的六个标准执行步骤](/assets/slides/19_virtualmemory/slide-45.jpg)

**TLB Shootdown 执行步骤（TLB Shootdown Steps）**

1. 发起核心上的操作系统**锁定该页表项（PTE）**（OS on initiating core locks the page table entry (PTE)）。
2. 操作系统**生成可能正在使用该 PTE 的处理器核心列表**（OS generates list of cores that may be using this PTE）。
3. 发起核心向列表中的其他核心发送**核间中断（Inter-Processor Interrupt, IPI）**（Initiating core sends Inter-Processor Interrupt (IPI) to other cores）：
   - 请求它们失效各自本地 TLB 中对应的翻译表项（Requesting that they invalidate their corresponding TLB entry）。
4. 发起核心**失效自身本地 TLB 表项**，并**等待所有远端核心返回确认信号（Acks）**（Initiating core invalidates local TLB entry; waits for acks）。
5. 其他核心收到中断后，暂停当前工作并**执行中断处理程序**（Other cores receive interrupts; execute interrupt handler）：
   - 失效本地 TLB 中的相关表项（Invalidate TLBs）；
   - 向发起核心回发一条**确认消息（Ack）**（Send an ack back to the initiating core）。
6. 一旦发起核心**集齐所有确认消息** $\rightarrow$ **解锁该 PTE**（Once initiating core receives all acks $\rightarrow$ unlocks PTE）。

### Slide 46 · TLB Shootdown 图解第 1 步：锁定页表项（Lock PTE）

![Slide 46：TLB Shootdown 第 1 步——Core 0 上的操作系统锁定主存中的 PTE](/assets/slides/19_virtualmemory/slide-46.jpg)

**1. 锁定页表项（1. Lock Page Table Entry）**

- **图示说明**：运行在发起核心 `Core 0` 上的操作系统（紫色 `OS` 框）沿着红色箭头访问主存基数页表中的目标 `pte`，并对其加锁（图中 `pte` 旁出现紫色挂锁图标），防止在更新和同步失效期间其他核心并发修改同一页表项。

### Slide 47 · TLB Shootdown 图解第 2 步：生成目标核心列表

![Slide 47：TLB Shootdown 第 2 步——生成可能缓存该 PTE 的目标核心集合](/assets/slides/19_virtualmemory/slide-47.jpg)

**2. 生成核心列表（2. Generate list of cores）**

- **图示说明**：在保持主存中 `pte` 处于加锁状态的同时，`Core 0` 上的操作系统查询该进程地址空间的活跃核心位图（CPU mask），计算出可能在其私有 TLB 中缓存了该映射的目标核心集合——图中以红色标注为 `{ 1, 2, ...N}`。

### Slide 48 · TLB Shootdown 图解第 3 步：向其他核心发送核间中断（IPI）

![Slide 48：TLB Shootdown 第 3 步——Core 0 向 Core 1..N 广播核间中断 IPI](/assets/slides/19_virtualmemory/slide-48.jpg)

**3. 向其他核心发送 IPI（3. Send IPIs to Other Cores）**

- **图示说明**：`Core 0` 依据目标集合 `{ 1, 2, ...N}`，沿红色弧形箭头向 `Core 1`、`Core 2` 直至 `Core N` 发送**核间中断**（IPI），通知这些远端核心立即陷入操作系统中断服务例程以清除对应 TLB 表项。
- **页脚注释**：**IPI** = 核间中断（Inter-Processor Interrupts）。

### Slide 49 · TLB Shootdown 图解第 4 步：失效本地 TLB

![Slide 49：TLB Shootdown 第 4 步——Core 0 失效本地 TLB 0](/assets/slides/19_virtualmemory/slide-49.jpg)

**4. 失效本地 TLB（4. Invalidate local TLB）**

- **图示说明**：发出 IPI 后，发起核心 `Core 0` 随即执行本地 TLB 失效指令（例如 x86 上的 `invlpg`），清除自身 `TLB 0` 中的旧表项（图中 `TLB 0` 上叠加了红色禁止/失效标志），随后进入同步等待状态，等待远端核心的确认回复。

### Slide 50 · TLB Shootdown 图解第 5 步：远端核心执行中断处理程序并失效 TLB

![Slide 50：TLB Shootdown 第 5 步——远端核心运行 OS 中断处理程序并失效各自 TLB](/assets/slides/19_virtualmemory/slide-50.jpg)

**5. 中断处理程序失效各核 TLB（5. Interrupt Handler Invalidate TLBs）**

- **图示说明**：`Core 1`、`Core 2` 直至 `Core N` 接收到 IPI 后，被迫打断正在执行的用户态线程，陷入操作系统内核执行中断处理程序（图中每个目标核心上方均亮起紫色的 `OS` 框），并在各自本地清除陈旧的翻译表项（`TLB 1`、`TLB 2`、`TLB N` 上均叠加红色失效标志）。

### Slide 51 · TLB Shootdown 图解第 6 步：收集全部确认（Acks）并解锁 PTE

![Slide 51：TLB Shootdown 第 6 步——收集全部确认消息并解锁 PTE](/assets/slides/19_virtualmemory/slide-51.jpg)

**6. 接收全部确认并解锁 PTE（6. Receive all acks and unlock PTE）**

- **图示说明**：所有目标核心（`Core 1`、`Core 2`、$\dots$、`Core N`）在完成本地 TLB 失效后，沿图中绿色弧形箭头向发起核心 `Core 0` 回送确认消息（**Acks**）。只有当 `Core 0` 收集齐集合 `{ 1, 2, ...N}` 中全部核心的 `Ack` 后，才能确保全系统不再存在任何陈旧的 TLB 副本，此时才安全解锁主存中的 `pte` 并恢复正常执行。

### Slide 52 · TLB Shootdown 执行时间线（Timeline）分析

![Slide 52：多核线程环境下 TLB Shootdown 的详细执行时间线](/assets/slides/19_virtualmemory/slide-52.jpg)

**TLB Shootdown 的执行时间线（Timeline of TLB Shootdown）**

- **图示详析**：纵轴为不同处理器**核心**（Cores，包含运行 `Process A` 的发起核心，以及运行同一进程线程 `Process A: Thread B` 与 `Process A: Thread C`［原图误拼为 Tread C］的两个远端核心），横轴为**时间**（Time）：
  - **发起核心（第 1 行）**：运行 `Process A` $\rightarrow$ 触发 PTE 修改（`Trigger PTE Modification`）$\rightarrow$ **冲刷流水线**（Flush Pipeline，红色）$\rightarrow$ **保存上下文**（Save Context，灰色）$\rightarrow$ 执行**页表更新**（Page Table Update）$\rightarrow$ **计算受影响核心集合**（Calculate Victim Set，蓝色）$\rightarrow$ **发送 IPI**（Send IPIs，紫色，发出两条斜向下箭头指向 Thread B 与 Thread C）$\rightarrow$ **本地 TLB 失效**（TLB Invalidate，黄色）$\rightarrow$ 漫长的**阻塞等待**（Wait，橙色长条）$\rightarrow$ 陆续收到 Thread B 和 Thread C 发回的 `Ack` $\rightarrow$ **恢复上下文**（Restore Context，灰色）$\rightarrow$ **冲刷流水线**（Flush Pipeline，红色）$\rightarrow$ 恢复执行 `Process A`。
  - **远端核心（第 2、3 行）**：原本正常运行 `Process A: Thread B` / `Thread C` $\rightarrow$ 收到 `IPI` 被强行打断 $\rightarrow$ **冲刷流水线**（Flush Pipeline）$\rightarrow$ **保存上下文**（Save Context）$\rightarrow$ **TLB 失效**（TLB Invalidate）$\rightarrow$ 回发 `Ack` $\rightarrow$ **恢复上下文**（Restore Context）$\rightarrow$ **冲刷流水线**（Flush Pipeline）$\rightarrow$ 恢复执行 `Process A`。
- **核心结论**：**对多线程应用程序造成极为显著的性能冲击**（Substantial performance impact on multithreaded applications）——不仅发起核心需要长时间空等，所有受波及核心都必须经历两次流水线冲刷、中断上下文切换以及随后的 TLB 冷启动缺失。

### Slide 53 · TLB Shootdown 的性能开销与核数可扩展性

![Slide 53：Windows、Linux 与 Barrelfish 在 2 至 32 核上的 TLB Shootdown 延迟曲线](/assets/slides/19_virtualmemory/slide-53.jpg)

**TLB Shootdown 的性能表现（Performance of TLB Shootdown）**

- **图表解析**：横轴为处理器**核心数**（Cores，从 $2$ 核扩展至 $32$ 核），纵轴为单次 TLB Shootdown 的**延迟**（Latency，单位为 $\text{cycles} \times 1000$，范围 $0 \sim 60$），对比了三种操作系统（带误差棒）：
  - **Windows**（绿色曲线）：开销随核数呈陡峭线性攀升，从 2 核时的约 $6{,}000$ 周期飙升至 8 核时的约 $14{,}000$ 周期、16 核时的约 $25{,}000$ 周期，到 32 核时高达约 **$46{,}000$ 周期**。
  - **Linux**（蓝色曲线）：同样随核数线性增长，从 2 核的约 $5{,}000$ 周期升至 8 核的约 $10{,}500$ 周期、16 核的约 $16{,}000$ 周期，到 32 核时达到约 **$30{,}000$ 周期**。
  - **Barrelfish**（红色曲线，多内核 Multikernel 架构）：虽然在 2 核时基准开销略高（约 $10{,}500$ 周期），但依靠显式消息传递与去中心化状态复制展现出优异的可扩展性，到 32 核时仅缓慢增至约 **$17{,}500$ 周期**。
- **核心要点**：
  - **代价高昂的操作**（Expensive operation）——例如，在 8 核及以上规模时单次操作即超过 **10,000 个时钟周期**（e.g., over 10,000 cycles on 8 or more cores）。
  - **随着核心数增加，开销持续恶化**（Gets more expensive with increasing number of cores）。
- **图片来源**：Baumann 等人，*“The Multikernel: a New OS Architecture for Scalable Multicore Systems.”*，发表于 SOSP '09 会议论文集。

### Slide 54 · 随堂小测（Quiz Time）

![Slide 54：随堂小测口令页](/assets/slides/19_virtualmemory/slide-54.jpg)

**随堂小测（Quiz Time）**

- 课堂测验口令：`babelfish`（供课堂现场参与答题互动使用）。

### Slide 55 · 延伸阅读：Mach 机器无关虚拟内存管理（ASPLOS II, 1987）

![Slide 55：延伸阅读——CMU Mach 机器无关虚拟内存管理经典论文（ASPLOS II, 1987）](/assets/slides/19_virtualmemory/slide-55.jpg)

**延伸阅读（Further reading）**

- **论文链接**：https://dl.acm.org/doi/pdf/10.1145/36206.36181
- **会议与年份**：**ASPLOS II - 1987**
- **论文首页截图与核心内容提要**：
  - **论文标题**：*Machine-Independent Virtual Memory Management for Paged Uniprocessor and Multiprocessor Architectures*（面向分页单处理器与多处理器体系结构的机器无关虚拟内存管理）
  - **作者与单位**：Richard Rashid、Avadis Tevanian、Michael Young、David Golub、Robert Baron、David Black、William Bolosky、Jonathan Chew（卡内基梅隆大学计算机科学系，Carnegie Mellon University）。
  - **摘要与引言要点**：
    - 论文系统阐述了 **CMU Mach 操作系统**中虚拟内存管理子系统的设计与实现，以及将其移植到超过半打单处理器与多处理器平台（包括 VAX 系列、IBM RT PC、SUN 3、Encore MultiMax、Sequent Balance 21000 等）的工程经验。
    - Mach 将**硬件相关部分**（pmap 层）高度隔离在**单个代码模块与一个头文件**中，把核心的虚拟内存数据结构与策略全部保持为机器无关，在不牺牲系统性能的前提下实现了极高的跨架构可移植性，并支持**大型稀疏虚拟地址空间**、**写时复制（Copy-on-Write）虚拟拷贝**、**任务间写时复制与读写内存共享**、**内存映射文件**以及**用户态自定义后端存储对象与分页器（Pagers）**——该设计深远影响了后来的 BSD、macOS（XNU）乃至现代多核操作系统的虚拟内存子系统。

---

## 6. 从虚拟内存到系统虚拟机与硬件虚拟化扩展（Slides 56–60）

### Slide 56 · 从虚拟内存到虚拟机（System Virtual Machines）

![Slide 56：从虚拟内存走向系统虚拟机与 Hypervisor](/assets/slides/19_virtualmemory/slide-56.jpg)

**从虚拟内存到虚拟机（From Virtual Memory to Virtual Machines）**

- **核心动机与使能条件**：
  - 支持强**隔离性与安全性**（Supports isolation and security）；
  - 支持在众多互不相关的用户之间**共享底层物理硬件**（Sharing hardware among many unrelated users，云计算多租户的基石）；
  - 受益于处理器原始算力的大幅提升，使虚拟化引入的额外开销变得可以接受（Enabled by raw speed of processors, making the overhead more acceptable）。
- **核心概念**：允许向用户程序呈现不同的指令集架构（ISA）与操作系统（Allows different ISAs and OS to be presented to user programs）：
  - 这类虚拟机称为**系统虚拟机**（“System Virtual Machines”, SVM）；
  - 管理并支撑系统虚拟机的底层软件称为**虚拟机监控器**（“virtual machine monitor”, **VMM**）或**宿主机管理程序**（“**hypervisor**”）；
  - 运行在虚拟机监控器之上的各个独立虚拟机实例称为**客户机虚拟机**（“**guest VMs**”）。

### Slide 57 · 虚拟机监控器（VMM）与硬件支持需求

![Slide 57：VMM 的行为约束与底层硬件特权模式要求](/assets/slides/19_virtualmemory/slide-57.jpg)

**虚拟机监控器需求（VMM Requirements）**

- **对客户机软件的约束**（Guest software should）：
  - 行为表现应当与运行在原生裸机硬件上完全一致（Behave as if running on native hardware）；
  - 绝不允许擅自更改真实系统物理资源的分配（Not be able to change allocation of real system resources）。
- **对 VMM 的调度能力要求**：
  - VMM 必须能够对不同的客户机执行**上下文切换**（VMM should be able to "context switch" guests）。
- **对底层硬件的支持要求**（Hardware must allow）：
  - 提供**系统态与用户态**处理器运行模式（System and user processor modes，注：原幻灯片将 user 误印为 use）；
  - 提供用于分配和管理系统资源的**特权指令子集**（Privileged subset of instructions for allocating system resources），确保客户机执行敏感操作时能够陷入 VMM 接管。

### Slide 58 · 虚拟机对虚拟内存的影响：真实内存与影子页表

![Slide 58：虚拟机环境下的三层内存抽象与影子页表机制](/assets/slides/19_virtualmemory/slide-58.jpg)

**虚拟机对虚拟内存的影响（Impact of VMs on Virtual Memory）**

- **每个客户机操作系统都维护着自己独立的一套页表**（Each guest OS maintains its own set of page tables）：
  - VMM 在虚拟内存与真实物理内存之间引入了一个新的中间内存层级，称为**真实内存**（“real memory”，即客户机物理内存 Guest Physical Memory）；
  - 为供不支持硬件二级翻译的 MMU 使用，VMM 维护一张**影子页表**（Shadow page table），直接将**客户机虚拟地址**映射到**宿主机物理地址**（maps guest virtual addresses to physical addresses）；
  - 这要求 VMM 必须能够**截获并感知客户机对其自身页表的每一次修改**（Requires VMM to detect guest's changes to its own page table），以保持影子页表与客户机页表的同步；
  - 若体系结构将访问页表基址指针（如 `CR3`）定义为特权操作，则该拦截机制能够自然触发陷入（Occurs naturally if accessing the page table pointer is a privileged operation）。

### Slide 59 · 虚拟机对虚拟内存的影响：二维嵌套页表遍历（24 步访存）

![Slide 59：硬件嵌套页表环境下的二维页表遍历（最坏 24 次串行访存）图解](/assets/slides/19_virtualmemory/slide-59.jpg)

**虚拟机对虚拟内存的影响：二维嵌套页表遍历（Impact of VMs on Virtual Memory）**

- **地址翻译公式**：在硬件辅助的**嵌套页表**（Nested Page Tables / Intel EPT）机制下，客户机虚拟地址必须经历两维正交翻译：

$$\text{gVA（客户机虚拟地址）} \xrightarrow{\text{Guest PT（gCR3）}} \text{gPA（客户机物理地址）} \xrightarrow{\text{Nested PT / EPT（EPTP）}} \text{sPA（宿主机系统物理地址）}$$

- **图示 24 步最坏遍历路径详析**：
  - 左侧输入客户机虚拟地址 `gVA`，按 x86-64 四级页表切分为 `gVA[47:39]`（`gL4`）、`gVA[38:30]`（`gL3`）、`gVA[29:21]`（`gL2`）、`gVA[20:12]`（`gL1`）以及页内偏移 `gVA[11:0]`；宿主机扩展页表基址由寄存器 `EPTP` 指定。
  - **第 1 行（获取 `gL4`）**：`gCR3` 与 `gVA[47:39]` 组合得到的是客户机物理地址 `GPA`，必须先走完 4 级宿主机嵌套页表（`nL4 (1)` $\rightarrow$ `nL3 (2)` $\rightarrow$ `nL2 (3)` $\rightarrow$ `nL1 (4)`）将其翻译为真实物理地址，才能执行第 **5** 次访存读取客户机表项 `gL4`（圆圈 `5`）。
  - **第 2 行（获取 `gL3`）**：由 `gL4` 拼接 `gVA[38:30]` 得到新的 `GPA`，再次遍历 4 级嵌套页表（`nL4 (6)` $\rightarrow$ `nL3 (7)` $\rightarrow$ `nL2 (8)` $\rightarrow$ `nL1 (9)`），再执行第 **10** 次访存读取 `gL3`（圆圈 `10`）。
  - **第 3 行（获取 `gL2`）**：由 `gL3` 拼接 `gVA[29:21]`，遍历 `nL4..nL1`（步骤 `11`–`14`），再读取 `gL2`（圆圈 `15`）。
  - **第 4 行（获取 `gL1`）**：由 `gL2` 拼接 `gVA[20:12]`，遍历 `nL4..nL1`（步骤 `16`–`19`），再读取最终客户机页表项 `gL1`（阴影圆圈 `20`）。
  - **第 5 行（翻译最终数据页 `gPA` $\rightarrow$ `sPA`）**：由 `gL1` 拼接页内偏移 `gVA[11:0]` 终于得到目标数据的客户机物理地址 `gPA`，但还必须执行第 5 轮完整的 4 级嵌套页表遍历（`nL4 (21)` $\rightarrow$ `nL3 (22)` $\rightarrow$ `nL2 (23)` $\rightarrow$ `nL1 (24)`），方能产出最终的**宿主机系统物理地址**（`sPA`）并填入 TLB（`To TLB`）。
- **开销放大与硬件缓存标注**：
  - 相比原生模式下的 4 次访存，四级嵌套四级在最坏情况下需要 $(4 + 1) \times 4 + 4 = 24$ 次串行内存访问（若算上最后访问真实数据本身则共 25 次），呈现 $O(N \times M)$ 的二次方级放大！
  - 图中**红色矩形框**高亮标出了 4 次客户机页表访问（`gL4`、`gL3`、`gL2`、`gL1`）；
  - 图底部图例揭示了现代硬件用来截断二维遍历的两大缓存机制：
    - **虚线弧箭头**：**嵌套 TLB 缓存**（NTLB Caching），直接缓存 `gPA` $\rightarrow$ `sPA` 映射，跳过对应的 4 级嵌套遍历（`nL4..nL1`）；
    - **方框与圆圈**：**页表遍历缓存**（PWC Caching），分别缓存宿主机嵌套页表（方框）与客户机页表（圆圈）的高层中间目录项。

### Slide 60 · 硬件虚拟化扩展（Virtualization Extensions）的核心目标

![Slide 60：现代处理器硬件虚拟化扩展的五大设计目标](/assets/slides/19_virtualmemory/slide-60.jpg)

**硬件虚拟化扩展（Virtualization Extensions）**

- **核心设计目标（Objectives）**：
  - **避免在虚拟机切换时清空 TLB**（Avoid flushing TLB，通过引入 VPID/ASID 标记区分不同客户机与 Hypervisor 的 TLB 表项）；
  - **使用硬件嵌套页表取代软件影子页表**（Use nested page tables instead of shadow page tables，消除客户机频繁修改页表引发的 VM-Exit 开销）；
  - **允许外设使用直接内存访问（DMA）搬运数据**（Allow devices to use DMA to move data，例如借助 IOMMU 实现设备 DMA 地址的安全翻译与隔离）；
  - **允许客户机操作系统直接处理设备中断**（Allow guest OS's to handle device interrupts，减少 Hypervisor 介入模拟中断的开销）；
  - **面向安全增强：允许程序管理加密的代码段与数据段**（For security: allow programs to manage encrypted portions of code and data，支撑现代机密计算与硬件内存加密）。
