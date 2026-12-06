本讲为卡内基梅隆大学（CMU）15-418/15-618（Fall 2026）《并行计算机体系结构与编程》（Parallel Computer Architecture and Programming）第一讲，共 39 页官方讲义。课程由 Brian Railing 与 Dimitrios Skarlatos 联合主讲。本讲首先介绍课程组织、作业项目、考核权重与学术诚信规范，随后回溯并行计算与单核处理器性能的演进历程，剖析 2004 年「功耗密度墙」带来的体系结构拐点，展示现代多核 CPU 与 GPU 的片上并行格局，并借助并行计算机定义、加速比公式及三场课堂演示，系统引出贯穿全学期的三大核心主题：**可扩展并行程序设计**、**并行计算机硬件实现**与**效率思维**。

---

## 一、课程介绍与教学安排（Slides 01–12）

### Slide 01 · 课程封面：为何需要并行？为何关注效率？

![Slide 01：课程封面 Why Parallelism? Why Efficiency?](/assets/slides/01_whyparallelism/slide-01.jpg)

- **第 1 讲（Lecture 1）**：为何需要并行？为何关注效率？（Why Parallelism? Why Efficiency?）
- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418/15-618，2026 年秋季学期（Fall 2026）

### Slide 02 · 授课教师与助教团队

![Slide 02：授课教师 Brian Railing 与 Dimitrios Skarlatos 及助教团队](/assets/slides/01_whyparallelism/slide-02.jpg)

- **大家好！（Hi!）**
- **主讲教师**（页面左侧展示两位教授的个人照片与姓名）：
  - **Brian Railing**
  - **Dimitrios Skarlatos**
- **以及……（Plus...）**：一支不断壮大的助教团队（An evolving collection of teaching assistants）。

### Slide 03 · 选课现状与候补名单（Wait List）机制

![Slide 03：选课现状与候补名单转正规则](/assets/slides/01_whyparallelism/slide-03.jpg)

本页以左右双栏展示开课前的选课名额状态及候补名单（Wait List）处理流程：

- **选课状态（截至 8 月 23 日周日 10:00）**：
  - 已注册选课学生：**119 人**
  - 候补名单（Wait List）人数：**36 人**
  - 课程名额上限：**约 120 人（120?）**
  - 剩余空位：**约 1 个（~1 slots）**
- **如果你已成功注册选课（If you are registered）**：
  - 完成 **Assignment 1**（第 1 次作业）
    - 截止日期：**9 月 9 日（Sept 9）**
  - 如果觉得课程难度过高，请在 **9 月 4 日（Sept 4）** 前退课，以便为候补同学释放名额。
- **清理候补名单规则（Clearing Wait List）**：
  - 请于 **9 月 3 日 21:59（Sept 3, 21:59pm）** 前完成 Assignment 1
  - 无需预先拥有 Autolab 账号（No Autolab account required）
  - 课程组将择优录取表现最出色的学生（We will enroll top-performing students）
  - *就是这么简单！（It's that simple!）*
  - 录取结果预计将于 **9 月 4 日左右（Sept 4?）** 通知。

### Slide 04 · 章节过渡：你在本课程中将做什么？

![Slide 04：章节过渡 What will you be doing in this course?](/assets/slides/01_whyparallelism/slide-04.jpg)

- **你在本课程中将做什么？（What will you be doing in this course?）**

本页为章节过渡页，引出接下来对编程作业、期末项目、习题、考试与评分体系的详细介绍。

### Slide 05 · 四大编程作业概览

![Slide 05：四次编程作业与对应并行硬件平台](/assets/slides/01_whyparallelism/slide-05.jpg)

- **四次编程作业（Four programming assignments）**：
  - 第 1 次作业独立完成，其余 3 次作业均采用两人组队形式完成（First assignment is done individually, the rest will be done in pairs）。
  - 每次作业采用一种不同的并行编程环境（Each uses a different parallel programming environment）。
  - 每次作业均包含 **性能测量**（measurement）、**瓶颈分析**（analysis）与 **性能优化调优**（tuning）。
  - 评分不仅考察代码实现，还将包含你的实验分析报告以及与助教的当面评审（review with TAs）。

页面下方以 $2 \times 2$ 图文网格展示了四次编程作业及其对应的典型并行计算硬件照片：

1. **Assignment 1：SIMD 向量化与多核并行（SIMD and multi-core parallelism）**——配图为 Intel Xeon 多核处理器芯片。
2. **Assignment 2：NVIDIA GPU 上的 CUDA 编程（CUDA programming on NVIDIA GPUs）**——配图为 NVIDIA 独立 GPU 加速卡。
3. **Assignment 3：基于共享地址空间模型的并行编程（Parallel Programming via a Shared-Address Space Model）**——配图为大型共享内存多机柜超级计算机。
4. **Assignment 4：基于消息传递模型的并行编程（Parallel Programming via a Message Passing Model）**——配图为多机柜分布式大规模并行计算集群。

### Slide 06 · 期末自主研究项目

![Slide 06：期末自主研究项目要求](/assets/slides/01_whyparallelism/slide-06.jpg)

- **期末项目（Final project）**：
  - 为期 **5 周** 的自选主题期末项目（5-week self-selected final project）。
  - 以小组形式开展，默认 **每组 2 人**（Performed in groups, by default 2 people per group）。
  - **从今天起就开始构思你的项目选题！（Keep thinking about your project ideas starting TODAY!）**
  - 学期末举行项目海报展示会（Poster session at end of term）。

### Slide 07 · 课后习题与同伴互评机制

![Slide 07：课后习题安排与同伴互评评分细则](/assets/slides/01_whyparallelism/slide-07.jpg)

- **课后习题（Exercises）**：
  - 全学期共 **5 次\*** 课后习题作业（Five\* homework exercises）：
    - 穿插安排在整个学期的教学进度中（Scheduled throughout term）。
    - 专门用于帮助你巩固核心概念与备考（Designed to prepare you for the exams）。
    - 采用 **同伴互评**（Peer graded）方式评分：
      - 促进同学之间的交流协作，并通过剖析他人的解答加深理解（Connecting with peers, learning by analyzing answers）。
      - **$\frac{1}{3}$** 成绩取决于认真完成的投入度（effort）。
      - **$\frac{1}{3}$** 成绩取三位同伴所给评分中的最高分（max of three peer grades）。
      - **$\frac{1}{3}$** 成绩取决于按时完成对三位同伴作业的评审（completing three peer grades）。
- **页底脚注**：\* 实际习题次数可能会多于 5 次；单次题量会相应缩放，因此次数更多意味着每次习题的长度会更短（Could be more than five exercises. Length will scale, so more assignments will be shorter assignments.）。

### Slide 08 · 考试安排

![Slide 08：考试形式与安排](/assets/slides/01_whyparallelism/slide-08.jpg)

- **考试（Exams）**：
  - 本课程设置**两次期中形式的考试**（We will have two midterm-style exams）：
    - 每次考试大致覆盖半个学期的课程内容（Each will cover roughly half of course content）。
  - **不设期末笔试**（No final exam）：
    - 学校安排的期末考试时段将专门用于期末项目的展示与答辩（Final exam slot will be used for the final projects）。

### Slide 09 · 课程总评成绩构成与迟交政策

![Slide 09：课程总评成绩权重与迟交政策](/assets/slides/01_whyparallelism/slide-09.jpg)

- **成绩构成（Grades）**：
  - **25%**：编程作业，共 4 次（Programming assignments (4)）
  - **40%**：考试，共 2 次（Exams (2)）
  - **25%**：期末项目（Final project）
  - **10%**：随堂测验与课后习题（Quizzes and Exercises）
- **迟交政策（Late days）**：每位学生在所有编程作业中累计享有最多 **5 天迟交额度**，具体使用细则请参阅课程教学大纲（Each student gets up to five late days on programming assignments; see syllabus for details）。

### Slide 10 · 课程起步与学习资源

![Slide 10：课程起步指引与学习资源链接](/assets/slides/01_whyparallelism/slide-10.jpg)

- **课程起步（Getting started）**：
  - **访问课程主页**（Visit course home page）：`http://www.cs.cmu.edu/~418/`
  - **使用 Ed 讨论区提问**（Use ed for questions）：`https://edstem.org/us/courses/102588/discussion`
  - **教材说明（Textbook）**：
    - 本课程没有指定的强制教材，但请参阅课程网站列出的推荐参考资料（There is no course textbook, but please see web site for suggested references）。
    - Canvas 平台上也提供了额外的补充讲义笔记（Canvas also includes additional lecture notes）。
  - **寻找搭档（Find a Partner）**：
    - 用于共同完成 **Assignments 2–4** 以及 **期末项目（final project）**。

### Slide 11 · 课堂时间与教学形式

![Slide 11：上课时间、习题课与期末项目停课安排](/assets/slides/01_whyparallelism/slide-11.jpg)

- **关于上课时间安排（Regarding the class meeting times）**：
  - **上课时间**：每周一、三、五 **9:30–10:50**（Class MWF 9:30-10:50）
    - 以正课讲授为主（Lectures, mostly）。
    - 穿插安排若干「习题课 / 辅导课」（Some additional "recitations"）：
      - 专门针对即将发布的编程作业，讲解完成作业所需掌握的关键知识与工具（Targeted toward things you need to know for an upcoming assignment）。
    - 包含课堂短测验（Short quizzes）。
  - **学期最后阶段停课**（No classes last part of the term）：
    - 留出整块时间，让你专心投入期末项目研发（Let you focus on projects）。

### Slide 12 · 协作规范与学术诚信（允许与禁止）

![Slide 12：课程协作规范与学术诚信政策](/assets/slides/01_whyparallelism/slide-12.jpg)

- **协作规范：允许与禁止（Collaboration: Acceptable & Unacceptable）**：
  - **允许做的事（Do）**：
    - 熟悉课程学术诚信政策（Become familiar with course policy）：`http://www.cs.cmu.edu/~418/academicintegrity.html`
    - 与授课教师、助教以及你的搭档交流讨论（Talk with instructors, TAs, partner）。
    - 与其他同学进行思路层面的头脑风暴（Brainstorm with others）。
    - 查阅互联网（WWW）上的通用技术资料（Use general information on WWW）。
  - **禁止做的事（Don't）**：
    - 抄袭他人代码或将自己的代码提供给任何人（Copy or provide code to anyone）。
    - 使用互联网上专门针对 15-418/618 课程的特定资料或解答（Use information specific to 15-418/618 on WWW）。
    - 将自己的代码放置在他人可公开访问的位置（Leave your code in accessible place）：
      - **无论是现在还是将来都不允许**（Now or in the future，例如公开的 GitHub 仓库）。

---

## 二、并行计算发展简史：从科学超算到 AI 集群（Slides 13–16）

### Slide 13 · 并行计算简史（一）：面向科学计算的超级计算机

![Slide 13：早期面向科学计算的超级计算机代表系统](/assets/slides/01_whyparallelism/slide-13.jpg)

- **并行计算简史（A Brief History of Parallel Computing）**：
  - **最初焦点（始于 1970 年代）**：面向科学计算的「超级计算机」（Initial Focus, starting in 1970s: "Supercomputers" for Scientific Computing）。

本页配图展示了从 1970 年代到现代的四代标志性科学计算并行系统：

1. **CMU C.mmp（1971 年）**：卡内基梅隆大学研制的早期共享内存多处理器机房档案照片，由 **16 颗 PDP-11 处理器** 构成。
2. **Cray X-MP（约 1984 年）**：标志性的红黑配色 C 形圆柱机柜照片，配备 **4 颗向量处理器（vector processors）**。
3. **Thinking Machines CM-2（约 1987 年）**：标志性的黑色立方体机箱（面板嵌有闪烁的红色指示灯阵列）与控制台照片，采用大规模 SIMD 架构，集成 **65,536 颗 1-bit 处理器 + 2,048 颗浮点协处理器**。
4. **匹兹堡超级计算中心（PSC）Bridges 系统**：页面底部展示了该集群的三维多层树状互连拓扑可视化图（右侧箭头标注「Bridges at the Pittsburgh Supercomputer Center」），说明其拥有 **800+ 计算节点**，并采用**异构体系结构（Heterogenous Structure）**，通过高速互连网络将不同类型的常规计算节点、大内存节点与 GPU 节点统一整合。

### Slide 14 · 并行计算简史（二）：企业级数据库与 Web 事务处理

![Slide 14：企业级数据库服务器与纵向扩展大型机的兴衰](/assets/slides/01_whyparallelism/slide-14.jpg)

- **并行计算简史（A Brief History of Parallel Computing）**：
  - 最初焦点（始于 1970 年代）：面向科学计算的「超级计算机」。
  - **另一大核心驱动应用（始于 1990 年代初）**：**数据库（Databases）**
    - 尤其是为 Web 服务处理**每秒数百万笔事务**（Especially, handling millions of transactions per second for web services）。

页面中部展示了两代经典的纵向扩展（scale-up）对称多处理（SMP）企业级数据库服务器照片：

- **Sun Enterprise 10000（约 1997 年）**：深紫色大型服务器机柜，配备 **16 颗 UltraSPARC-II 处理器**。
- **Oracle SuperCluster M7（现代代表，today）**：银色「SUPERCLUSTER EXTREME PERFORMANCE」一体化机柜，原讲义标注为 **4 × 32 核 SPARC M2 处理器**（对应 SPARC M7 系列多核平台）。
- **页面底部结论**：**RIP 2019——被云计算终结**（RIP 2019. Killed by cloud computing），象征着昂贵的专有纵向扩展大型机最终在互联网规模的水平扩展云计算浪潮下退出历史舞台。

### Slide 15 · 并行计算简史（三）：云计算与大规模数据中心

![Slide 15：云计算数据中心与分布式系统模型](/assets/slides/01_whyparallelism/slide-15.jpg)

- **并行计算简史（A Brief History of Parallel Computing）**：
  - **云计算（2000 年至今，Cloud computing: 2000–present）**
  - 使用海量、结构相对简单的商用处理器构建超大规模数据中心（Build out massive centers with many, simple processors）
    - 通过局域网（LAN）互连技术连接（Connected via LAN technology）
  - 采用**分布式系统编程模型**进行编程（Program using distributed-system models）
- **配图说明**：页面中央展示了一座超大规模数据中心机房长廊的照片，成排密集摆放的商用服务器机架通过规整的多色网络线缆互连。
- **课程边界声明**：大规模松耦合分布式云计算系统**并非本课程的核心内容**，想深入学习请选修 **CMU 15-440**（Not really the subject of this course — take 15-440）。

### Slide 16 · 当今时代：面向机器学习的并行计算

![Slide 16：面向机器学习的 Google TPU v4 芯片与集群](/assets/slides/01_whyparallelism/slide-16.jpg)

- **当今时代：面向机器学习的并行计算（Today: Parallel Computing for ML）**
- **当前焦点**：面向机器学习的「超级计算机」（Current Focus: "Supercomputers" for Machine Learning）。
- **配图与硬件参数解析**：
  - **上方全景照片**：一排共 8 台液冷高速互连机柜构成的 Google TPU v4 集群，标注为 **TPU v4 Cluster Google（2023）**，每个计算集群单元包含 **每 Pod 4,096 颗芯片（4096 Chips per Pod）**。
  - **左下方局部放大图**（通过一条红色指引线从上方集群机柜中引出）：单块 TPU v4 加速板卡及其高速互连线缆，标注为 **TPU v4 Chip（2023）**，单芯片峰值算力达 **275 TFLOPS（275 TeraFlops）**。

---

## 三、单核性能演进与 2004 年功耗密度墙（Slides 17–22）

### Slide 17 · 背景回顾：单核处理器性能的指数级增长

![Slide 17：1985-2003 年单核处理器性能对数坐标指数增长图](/assets/slides/01_whyparallelism/slide-17.jpg)

- **背景铺垫（Setting Some Context）**：
  - 在继续讲述多处理器发展的故事之前，让我们先暂停思考一个问题：
    - **问（Q）**：历史上单核处理器的性能一直在发生怎样的变化？（what had been happening with single-processor performance?）
  - **答（A）**：有史以来，单核处理器一直在**以指数级速度变得越来越快**（since forever, they had been getting **exponentially faster**）
    - **为什么？（Why?）**
- **图表解读**（图片来源：Olukotun and Hammond, *ACM Queue*, 2005）：
  - 横轴为年份，覆盖 **1985 年至 2003 年**（每两年一个刻度）。
  - 纵轴为**对数坐标**表示的单核相对性能，跨越五个数量级，从 `0.10`、`1.00`、`10.00`、`100.00`、`1000.00` 直至 `10000.00`。
  - 图中黑色散点从 1985 年左右的约 `0.5` 一路沿近似笔直的斜线爬升至 2003 年的超过 `1000`。在半对数坐标系中呈直线上升，直观印证了单核性能在近二十年间持续保持了超过三个数量级的**指数级增长**。

### Slide 18 · 处理器单核性能演进简史

![Slide 18：推动单核处理器性能指数级增长的四大技术支柱](/assets/slides/01_whyparallelism/slide-18.jpg)

- **处理器性能演进简史（A Brief History of Processor Performance）**：
  - **更宽的数据通路（Wider data paths）**：
    - 机器字长演进：$4\text{ bit} \to 8\text{ bit} \to 16\text{ bit} \to 32\text{ bit} \to 64\text{ bit}$
  - **更高效的流水线技术（More efficient pipelining）**：
    - 例如：每指令时钟周期数（Cycles Per Instruction, CPI）从 $3.5\text{ CPI} \to 1.1\text{ CPI}$
  - **深度挖掘指令级并行（Exploiting instruction-level parallelism, ILP）**：
    - **超标量（Superscalar）处理**：例如每个时钟周期可同时发射（issue）多达 4 条指令。
    - **乱序执行（Out-of-order）处理**：由硬件动态分析依赖关系，从串行指令流中自动抽取并行性。
  - **更高的时钟频率（Faster clock rates）**：
    - 例如：$10\text{ MHz} \to 200\text{ MHz} \to 3\text{ GHz}$
  - **在 1980 与 1990 年代**：实现了**巨大的指数级性能收益**（large exponential performance gains）
    - **然而之后……（and then...）**

### Slide 19 · 2004 年拐点：Intel 撞上功耗密度墙

![Slide 19：Pat Gelsinger ISSCC 2001 处理器功耗密度指数飙升曲线](/assets/slides/01_whyparallelism/slide-19.jpg)

- **并行计算简史（A Brief History of Parallel Computing）**：
  - 最初焦点（始于 1970 年代）：面向科学计算的「超级计算机」。
  - 另一大驱动应用（始于 1990 年代初）：数据库。
  - **2004 年历史拐点**：**Intel 撞上了功耗密度墙**（Inflection point in 2004: Intel hits the **Power Density Wall**）。
- **图表解读**（来源：Pat Gelsinger, ISSCC 2001）：
  - 纵轴为对数坐标下的**功耗密度（Power Density）**，单位为 $\text{W/cm}^2$，刻度涵盖 `1`、`10`、`100`、`1,000`、`10,000`；横轴为年代，从 `'70` 至 `'10`。
  - 图中绿色菱形数据点依次记录了 Intel 历代芯片的实测功耗密度：`4004`、`8008`、`8080`、`8085`、`8086`、`286`、`386`、`486` 直至 `Pentium® processors`，功耗密度从 1970–1980 年代的数 $\text{W/cm}^2$ 在 2000 年前后跃升至数十 $\text{W/cm}^2$。
  - 2000 年之后的黄色菱形外推曲线呈陡峭指数形态继续冲向 $100\text{ W/cm}^2$ 乃至 $1{,}000\text{ W/cm}^2$ 以上（原图上方原本用来类比热流密度的电热板、核反应堆等标注重叠区域在本页讲义中被蓝色色块遮盖，从而将视线聚焦于芯片自身功耗密度失控的物理极限）。

### Slide 20 · 《纽约时报》历史报道：Intel 的战略大转向

![Slide 20：2004年5月17日纽约时报关于Intel撞上热墙转向多核的报道节选](/assets/slides/01_whyparallelism/slide-20.jpg)

本页引用了《纽约时报》（*The New York Times*）于 2004 年 5 月 17 日刊登的著名报道节选，完整记录了芯片行业从「拉高单核主频」向「单芯片多核」转折的标志性时刻。以下为页面所载报道原文的完整中文翻译：

> **撞上技术高墙后，Intel 的重大战略转向（Intel's Big Shift After Hitting Technical Wall）**
>
> 最初的警讯来自一群热衷测试计算机芯片速度的硬件发烧友。今年，这个群体发现，Intel 公司最新一代微处理器运行起来竟然比其前代产品更慢、更烫。
>
> 他们无意中触及的，正是对 Intel 长期称霸半导体行业之核心策略的重大威胁——即永无止境地提升芯片的时钟主频。
>
> 随后在两周前，全球最大的芯片制造商 **Intel** 公开承认，其微处理器产品线已经**撞上了一堵「热墙」（thermal wall）**。受此影响，该公司正在**彻底调整其产品战略**，并解散了旗下一个最为前沿的芯片设计团队。**Intel 同时宣布，将放弃两项代号分别为 Tejas 与 Jayhawk 的先进芯片研发项目。**
>
> 如今，Intel 已踏上一条部分主要竞争对手率先采纳的技术路线：**通过在单颗芯片上集成多个处理器核心来获取更强的计算能力，而不再勉强压榨单个处理器的运行速度。**
>
> ……
> —— John Markoff，《纽约时报》（*New York Times*），2004 年 5 月 17 日

### Slide 21 · 指令级并行（ILP）见顶与主频缩放终结

![Slide 21：Intel CPU 历史演进趋势图——晶体管密度持续攀升，而主频、功耗与 ILP 全面见顶](/assets/slides/01_whyparallelism/slide-21.jpg)

- **标题**：指令级并行（ILP）潜力耗尽 + 时钟频率缩放终结（ILP tapped out + end of frequency scaling）
- **图表解读**：标题为 **Intel CPU Trends**（数据来源：Intel、Wikipedia、K. Olukotun），图片来源注明为 Herb Sutter 发表于 *Dr. Dobb's Journal*（2005）的名篇《*The Free Lunch Is Over*》（《免费的午餐结束了》）：
  - **横轴**：年份，从 **1970 年至 2010 年**（每 5 年一格）。
  - **纵轴**：对数坐标，刻度自 `0`、`1`、`10`、`100`、`1,000`、`10,000`、`100,000`、`1,000,000` 直至 `10,000,000`。
  - **代表性处理器里程碑箭头标注**：图中自下而上标注了 `386`、`Pentium`、`Pentium 4` 与 `Dual-Core Itanium 2` 所处的量级位置。
  - **四条核心趋势曲线（对应右下角图例）**：
    1. **绿色方块 = 晶体管密度（Transistor density）**：从 1970 年代至 2010 年始终沿着笔直的指数曲线高速攀升，摩尔定律仍在提供越来越多的片上晶体管。
    2. **深蓝圆点 = 时钟频率（Clock frequency）**：1970–2004 年间呈指数级增长，但在 2004 年前后于约 $3\text{ GHz}$ 处彻底走平——图中以红色方框圈出并标注：**处理器时钟频率停止增长（Processor clock rate stops increasing）**。
    3. **浅蓝三角 = 功耗（Power）**：随主频一路攀升后在 2004 年前后触及约 $100\text{ W}$ 上限并趋于水平封顶。
    4. **紫红圆点 = 指令级并行（Instruction-level parallelism, ILP）**：早在 2000 年前后便在个位数水平进入平台期——图中以红色方框圈出并标注：**无法再从 ILP 中获得进一步收益（No further benefit from ILP）**。

### Slide 22 · 程序员视角下的性能范式剧变

![Slide 22：2004 年前后程序员提升程序性能方式的根本对比](/assets/slides/01_whyparallelism/slide-22.jpg)

- **程序员视角下的性能（Programmer's Perspective on Performance）**
- **问题（Question）**：如何让你的程序跑得更快？（How do you make your program run faster?）
- **2004 年之前的答案（Answer *before* 2004）**：
  - **只需等上 6 个月，买一台新机器就行了！**（Just wait 6 months, and buy a new machine!）
  - *（或者如果你真的非常执着，也可以去学一学并行计算。）*（Or if you're really obsessed, you can learn about parallelism.）
- **2004 年之后的答案（Answer *after* 2004）**：
  - **你必须亲自编写高效 / 并行软件。**（You need to write fast / parallel software.）

---

## 四、现代并行计算硬件全景（Slides 23–25）

### Slide 23 · 当今无处不在的并行机器（Apple 产品线实例）

![Slide 23：Apple 产品线中的多核与异构并行设备实例](/assets/slides/01_whyparallelism/slide-23.jpg)

- **当今的并行机器（Parallel Machines Today）**
- **以 Apple 产品线为例（Examples from Apple's product line）**（产品图片来自 apple.com）：
  - **Mac Pro**：配备 **28 颗 Intel Xeon W 核心**。
  - **iMac Pro**：配备 **18 颗 Intel Xeon W 核心**。
  - **MacBook Pro Retina 15"**：配备 **8 颗 Intel Core i9 核心**。
  - **iPhone XS**：配备 **6 颗 CPU 核心**（其中 **2 颗高性能大核 + 4 颗低功耗小核**，2 fast + 4 low power）以及 **6 颗 GPU 核心**。

本页直观说明：并行计算机早已不再局限于国家实验室中的昂贵超算，从工作站、一体机、笔记本电脑到口袋里的智能手机，每一台现代计算设备本质上都是多核乃至异构并行系统。

### Slide 24 · Intel Coffee Lake Core i9（2019）片上结构

![Slide 24：Intel Coffee Lake Core i9 芯片裸片（Die）功能分区图](/assets/slides/01_whyparallelism/slide-24.jpg)

- **Intel Coffee Lake Core i9（2019）**
- **副标题**：单颗芯片上同时集成 **6 核 CPU + 多核 GPU**（6-core CPU + multi-core GPU integrated on one chip）。
- **芯片裸片（Die Shot）功能分区解读**：
  - **顶部区域**：`Memory Interface`（内存控制器与主存接口）。
  - **左侧区域**：`System Agent`（系统代理模块，负责片外 I/O、PCIe 总线及显示控制等功能）。
  - **中部区域**：6 颗 `CPU Core` 呈上下两排、每排 3 核规则排列；每个核心旁紧邻专属切片化的 `L3$`（三级共享缓存，L3 Cache）；上下两排核心之间横贯着 `Ring / Interconnect`（环形片上互连总线），将所有 CPU 核心、L3 缓存切片、系统代理与右侧 GPU 高速互联。
  - **右侧区域**：占据约三分之一硅片面积的 `Gen9.5 GPU + Media Capabilities`（第 9.5 代多核集成显卡及硬件媒体编解码引擎）。

### Slide 25 · NVIDIA GeForce GTX 1660 Ti GPU（2019）架构图

![Slide 25：NVIDIA GeForce GTX 1660 Ti GPU 内部功能模块框图](/assets/slides/01_whyparallelism/slide-25.jpg)

- **NVIDIA GeForce GTX 1660 Ti GPU（2019）**
- **核心标注**：拥有 **24 个主要处理模块**（24 major processing blocks），但实际上内部可用的并行度还要高得多得多……具体微架构细节将在后续课程中揭晓（but much, much more parallelism available... details coming soon）。
- **芯片架构框图详细解读**：
  - **顶部**：最上方为 `PCI Express 3.0 Host Interface`（PCIe 3.0 主机接口），其下方为贯穿全芯片的 `GigaThread Engine`（全局线程块调度引擎）。
  - **左右两侧**：左右边缘各分布 3 个、总计 6 个 `Memory Controller`（显存控制器），为大规模并行计算提供极高显存带宽。
  - **底部**：贯通芯片底部的共享 `L2 Cache`（二级缓存）。
  - **中部核心计算阵列**：由 **3 个 `GPC`**（Graphics Processing Cluster，图形处理集群）横向排布构成；每个 GPC 顶部配备一个 `Raster Engine`（光栅化引擎），内部包含 **4 个 `TPC`**（Texture Processing Cluster，纹理处理集群，顶部含 `PolyMorph Engine`），每个 TPC 内纵向排列 **2 个 `SM`**（Streaming Multiprocessor，流多处理器）。因此整颗芯片共有 $3 \times 4 \times 2 = 24$ 个 `SM`——这正是讲义所指的 24 个主要处理模块；而细看每个 SM 内部，还包含成排高密度的绿色执行单元阵列，支持远超 24 路的细粒度数据并行与线程级并行。

---

## 五、并行计算机定义、加速比与课堂演示洞察（Slides 26–34）

### Slide 26 · 章节过渡：什么是并行计算机？

![Slide 26：章节过渡 What is a parallel computer?](/assets/slides/01_whyparallelism/slide-26.jpg)

- **什么是并行计算机？（What is a parallel computer?）**

本页为过渡提问页，引出下一张幻灯片对「并行计算机」的正式定义与课程核心动机的界定。

### Slide 27 · 并行计算机的经典定义与核心关注点

![Slide 27：并行计算机的经典定义与性能、效率核心动机拆解](/assets/slides/01_whyparallelism/slide-27.jpg)

- **一种常见定义（One common definition）**：

> **并行计算机是一组相互协作以快速求解问题的处理单元的集合。**
> （A parallel computer is a **collection of processing elements** that **cooperate** to **solve problems** **quickly**.）

- **图中红色方框与箭头标注拆解**：
  - 红框圈出「**处理单元的集合**」（collection of processing elements）并向下指向：**我们将利用多个处理器来实现这一目标**（We're going to use multiple processors to get it）。
  - 红框圈出「**快速地**」（quickly）并向左下方指向本课程的两大核心诉求：
    - **我们关注性能 \***（We care about performance \*）
    - **我们关注效率**（We care about efficiency）
- **页底脚注**：\* 注：这与 CMU 15-213 中使用 `pthreads` 进行的「并发编程（concurrent programming）」动机截然不同（Note: different motivation from "concurrent programming" using pthreads in 15-213）——15-213 中的并发侧重逻辑上的多任务交互、响应性与正确性，而 15-418 中的并行计算核心目标在于利用多核硬件加速计算并榨取极致硬件效率。

### Slide 28 · 课堂演示 1：本学期的第一个并行程序

![Slide 28：课堂演示 1 本学期的第一个并行程序](/assets/slides/01_whyparallelism/slide-28.jpg)

- **课堂演示 1（DEMO 1）**
- **副标题**：本学期的第一个并行程序（This semester's first parallel program）

本页为课堂互动演示引导页：授课教师在现场以学生充当「处理器」，协作执行累加/计数等计算任务，直观演示并行加速与通信开销的真实表现。

### Slide 29 · 加速比（Speedup）的定义与公式

![Slide 29：并行加速比 Speedup 的定义与数学公式](/assets/slides/01_whyparallelism/slide-29.jpg)

- **加速比（Speedup）**
- 使用并行处理的一大核心动机是：**获得加速比**（One major motivation of using parallel processing: achieve a speedup）。
- 对于一个给定的计算问题（For a given problem），使用 $P$ 个处理器的加速比定义为：

$$\text{speedup}(\text{using } P \text{ processors}) = \frac{\text{execution time (using } 1 \text{ processor)}}{\text{execution time (using } P \text{ processors)}}$$

即使用 1 个处理器完成该问题所需的执行时间，除以使用 $P$ 个处理器完成同一问题所需的执行时间。

### Slide 30 · 课堂演示 1 观察结论：通信开销瓶颈

![Slide 30：课堂演示 1 观察结论——通信开销限制最大加速比](/assets/slides/01_whyparallelism/slide-30.jpg)

- **课堂演示 1 的观察结论（Class observations from demo 1）**：
  - **通信限制了最终能够达到的最大加速比**（Communication limited the maximum speedup achieved）
    - 在刚才的演示中，「通信」体现为同学们互相告知各自算出的局部求和结果（In the demo, the communication was telling each other the partial sums）。
  - **最小化通信开销能够有效提升加速比**（Minimizing the cost of communication improves speedup）
    - 例如将充当「处理器」的同学们在物理空间上移得更近，或者允许他们大声喊出结果以加快传递速度（Moving students ("processors") closer together, or let them shout）。

### Slide 31 · 课堂演示 2：扩展至两个「处理器」

![Slide 31：课堂演示 2 扩展至两个处理器](/assets/slides/01_whyparallelism/slide-31.jpg)

- **课堂演示 2（DEMO 2）**
- **副标题**：扩展至两个「处理器」（scaling up to two "processors"）

本页为第二场课堂互动演示引导页，用于对比在两个处理单元间任务切分不均与均衡分配对总执行时间的直接影响。

### Slide 32 · 课堂演示 2 观察结论：负载不均衡瓶颈

![Slide 32：课堂演示 2 观察结论——工作分配不均限制加速比](/assets/slides/01_whyparallelism/slide-32.jpg)

- **课堂演示 2 的观察结论（Class observations from demo 2）**：
  - **任务分配的不均衡限制了加速比**（Imbalance in work assignment limited speedup）
    - 部分充当「处理器」的学生提前完成了分派的工作而进入空闲状态（went idle），与此同时其他学生仍在埋头处理尚未完成的任务（Some students ("processors") ran out of work to do (went idle), while others were still working on their assigned task）。
  - **改善工作负载的分配方式能够直接提升加速比**（Improving the distribution of work improved speedup）。

### Slide 33 · 课堂演示 3：大规模并行执行

![Slide 33：课堂演示 3 大规模并行执行](/assets/slides/01_whyparallelism/slide-33.jpg)

- **课堂演示 3（DEMO 3）**
- **副标题**：大规模并行执行（massively parallel execution）

本页为第三场课堂互动演示引导页，调动全班同学充当大规模并行处理单元，直观暴露高通信计算比问题在扩展时的性能坍塌。

### Slide 34 · 课堂演示 3 观察结论：通信开销主导执行

![Slide 34：课堂演示 3 观察结论——通信成本可能主导并行计算](/assets/slides/01_whyparallelism/slide-34.jpg)

- **课堂演示 3 的观察结论（Class observations from demo 3）**：
  - 刚才交给全班求解的那个问题，**相对于计算量而言包含极其庞大的通信量**（The problem I just gave you has a significant amount of communication compared to computation）。
  - **通信开销可能会主导整个并行计算过程，从而极其严重地限制加速比**（Communication costs can dominate a parallel computation, **severely limiting** speedup）。

---

## 六、课程三大核心主题、设计哲学转向与总结（Slides 35–39）

### Slide 35 · 课程主题 1：设计与编写可扩展的并行程序

![Slide 35：课程主题 1 设计与编写可扩展的并行程序](/assets/slides/01_whyparallelism/slide-35.jpg)

- **课程主题 1（Course theme 1）**：设计与编写**能够良好扩展**的并行程序！（Designing and writing parallel programs ... **that scale**!）
- **并行思维（Parallel thinking）**：
  1. 将整体计算工作分解为能够安全并行执行的子任务块（Decomposing work into pieces that can safely be performed in parallel）。
  2. 将分解后的工作合理分配给各个处理器（Assigning work to processors）。
  3. 妥善管理处理器之间的通信与同步，使其不至于成为制约加速比的瓶颈（Managing communication/synchronization between the processors so that it does not limit speedup）。
- **实现上述任务的抽象与机制（Abstractions/mechanisms for performing the above tasks）**：
  - 使用主流并行编程语言编写高性能并行代码（Writing code in popular parallel programming languages）。

### Slide 36 · 课程主题 2：并行计算机硬件实现原理

![Slide 36：课程主题 2 并行计算机硬件实现原理与软硬件协同](/assets/slides/01_whyparallelism/slide-36.jpg)

- **课程主题 2（Course theme 2）**：并行计算机硬件实现——并行计算机究竟是如何工作的（Parallel computer hardware implementation: how parallel computers work）。
- **高效实现编程抽象的底层机制（Mechanisms used to implement abstractions efficiently）**：
  - 不同硬件实现方案的性能特征（Performance characteristics of implementations）。
  - 体系结构设计权衡：**性能 vs. 编程便利性 vs. 硬件成本**（Design trade-offs: performance vs. convenience vs. cost）。
- **为什么我需要了解底层硬件？（Why do I need to know about hardware?）**：
  - 因为底层机器的特性真的至关重要——回想此前课堂演示中通信速度如何决定整体加速比（Because the characteristics of the machine really matter — recall speed of communication issues in earlier demos）。
  - 因为你在乎效率与性能——毕竟，你写并行程序的目的正是为了追求速度和效率！（Because you care about efficiency and performance — you are writing parallel programs after all!）

### Slide 37 · 课程主题 3：建立效率（Efficiency）思维

![Slide 37：课程主题 3 建立效率思维——快不等于高效](/assets/slides/01_whyparallelism/slide-37.jpg)

- **课程主题 3（Course theme 3）**：思考效率（Thinking about efficiency）
- **核心警示**：**快不等于高效**（`FAST != EFFICIENT`）
- 仅仅因为你的程序在并行计算机上跑得比单核更快，并不意味着它正在高效地利用底层硬件资源（Just because your program runs faster on a parallel computer, it does not mean it is using the hardware efficiently）。
  - **思考题**：在一台配备 10 颗处理器的计算机上仅获得 $2\times$ 的加速比，这算是一个好结果吗？（Is 2x speedup on computer with 10 processors a good result?）
- **程序员视角（Programmer's perspective）**：充分发掘并利用机器所提供的各项硬件能力（make use of provided machine capabilities）。
- **硬件架构师视角（HW designer's perspective）**：权衡取舍，为系统选择最恰当的硬件能力组合，即最大化**性价比 / 性能成本比**（choosing the right capabilities to put in system: $\text{performance}/\text{cost}$，其中成本 `cost` 可以指芯片硅面积 silicon area、功耗 power 等约束）。

### Slide 38 · CPU 设计哲学的根本转向

![Slide 38：2004 年前后 CPU 设计哲学的根本性范式转向](/assets/slides/01_whyparallelism/slide-38.jpg)

- **CPU 设计哲学的根本转向（Fundamental Shift in CPU Design Philosophy）**：
- **2004 年之前（Before 2004）**：
  - 在给定的芯片面积预算内，不惜代价最大化**绝对性能**（within the chip area budget, maximize **performance**）
    - 采用日益激进的**推测执行**微架构，只为榨取指令级并行（increasingly aggressive speculative execution for ILP）。
- **2004 年之后（After 2004）**：
  - **芯片内部面积至关重要**，它直接限制了单颗芯片上能容纳的核心数量（area *within* the chip matters — limits # of cores/chip）：
    - 设计目标转向最大化**单位面积性能**（maximize **performance per area**）。
  - **功耗成为关键制约因素**，直接决定移动设备电池续航与数据中心供电散热成本（**power consumption** is critical — battery life, data centers）：
    - 设计目标转向最大化**每瓦特性能**（maximize **performance per Watt**）。
  - **最终结果（upshot）**：现代处理器架构演进的重心全面聚焦于提升处理器核心的**效率**（major focus on *efficiency* of cores）。

### Slide 39 · 本讲总结

![Slide 39：第一讲核心要点总结与课程欢迎词](/assets/slides/01_whyparallelism/slide-39.jpg)

- **总结（Summary）**：
  - **当今时代，单线程性能的提升极为缓慢**（Today, single-thread performance is improving very slowly）：
    - 若想让程序运行速度获得显著提升，程序就必须充分利用多个处理单元（To run programs significantly faster, programs must utilize multiple processing elements）。
    - 这意味着**你**必须掌握编写并行代码的能力（Which means *you* need to know how to write parallel code）。
  - **编写并行程序充满挑战**（Writing parallel programs can be challenging）：
    - 需要系统解决任务划分、通信与同步问题（Requires problem partitioning, communication, synchronization）。
    - 深入理解底层机器的硬件特性至关重要（Knowledge of machine characteristics is important）。
  - **我敢断言，只要你真正懂得如何驾驭它，你会发现现代计算机蕴含的算力远比你想象的强大得多！**（I suspect you will find that modern computers have tremendously more processing power than you might realize, if you just use it!）
  - **欢迎来到 CMU 15-418！（Welcome to 15-418!）**
