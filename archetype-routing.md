# 项目原型与模型路由

| 原型 | 常见主要目标 | 默认漏斗候选 | 常见计价模型 | 必须检查 |
|---|---|---|---|---|
| `commerce` | 销量、订单、GMV | visits → orders；也可 impressions → clicks → orders | CPC、CPA、固定费、GMV 分成 | SKU/ASP、退货、渠道 mix、GMV 与净收入差异 |
| `saas_b2b` | 新客户、ARR、pipeline | leads → MQL → SQL → won customers | CPL、CPA/CAC、固定内容/活动费 | ACV 与净 ARR、销售周期、赢单率、归因窗口 |
| `app_growth` | installs、activated users、paid users | impressions → clicks → installs → activated/paid | CPM、CPC、CPI、CPA | 自然量、留存、订阅转化、商店费用 |
| `event_brand` | registrations、attendees、qualified leads、reach | reach → visits → registrations → attendees/leads | CPM、CPL、每报名、固定制作/场地费 | 重复触达、到场率、线索质量、品牌目标不可伪装成收入 |
| `custom` | 用户定义 | 必须由文档明确给出 | 通用 per_input / per_thousand_input / per_outcome / percent_outcome_value / fixed | 目标、阶段、转化、分配、计价方式全部明确 |

## 选择规则

1. 商业模式和主要目标共同决定原型，不以项目名称猜测。
2. 两个原型都合理且预算公式会明显不同，才向用户确认。
3. 文档已经给出漏斗时优先采用文档，不强制套默认漏斗。
4. 每个渠道必须指定进入哪个漏斗阶段、承担多少目标结果、采用何种计价方式。
5. 计价方式：
   - `per_input`：输入量 × 单价，如 CPC/CPL/CPI；
   - `per_thousand_input`：输入量 ÷ 1000 × 单价，如 CPM；
   - `per_outcome`：目标结果 × 单价，如 CPA；
   - `percent_outcome_value`：结果 × 单位价值 × 比例；
   - `fixed`：固定费用。

