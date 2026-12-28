# KnowGap API 契约

这份文件只保留题库与通用约定。对话、学习空间、资料、日程、记忆等现役接口见 [free-chat.md](free-chat.md)、[course-materials.md](course-materials.md)、[ai-config-api.md](ai-config-api.md)，完整路径以后端 `/openapi.json` 为准。

第一版的“诊断工作台”接口（`POST /api/diagnosis`、`/api/sessions/*`、`GET/DELETE /api/memories`、`GET /api/search`）已删除。
旧版留下的会话和记忆行仍在数据库里，启动时由 `legacy_imports` 迁移一次，复制成对话和学习记忆；迁移不删除旧表。

## 通用约定

- 本地 Base URL：`http://127.0.0.1:8000`；前端使用 `NEXT_PUBLIC_API_BASE_URL`。
- 请求/响应 JSON；删除成功返回 204，无响应体。所有数组均直接返回数组，不包裹 `data`。
- 默认仅绑定 `127.0.0.1`，不公开多用户部署。
- CORS 默认允许 `http://localhost:3000` 和 `http://127.0.0.1:3000`。
- ID 为不透明字符串；时间为带时区的 UTC ISO 8601 字符串。

## 路径

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| GET | `/health` | `{"status":"ok"}`；不表示模型已配置 |
| GET | `/api/problems` | `Problem[]`；不返回参考解 |

## 题目

```ts
type Problem = {
  id: string;
  title: string;
  topic_key: string;
  prompt: string;
  input_sequence: number[];
  output_sequence: number[];
};
```

当前内置三道栈题，ID 为 `stack-sequence-001`、`stack-sequence-002`、`stack-sequence-003`。
`prompt` 已包含题目条件。题目内容以 API 为准，前端不要自行硬编码参考答案。

## 练习题的参考校验

对话里开启练习后，模型对作答的判断由后端校验（`chat/agent.py` 的 `validate_analysis`）：证据必须是学生原文的连续片段；
学生明确声明“合法／不合法／可能／不可能”等结论且与确定性栈模拟矛盾时，模型返回的 `correct` 会被丢弃，不记录这次作答。
后端不替模型编造误区或回复，也不自动重试收费调用。

校验使用保守的句首结论识别（`services/reference_guard.py` 的 `declared_verdict`），含糊、引用、条件句或相互矛盾的声明不自动判卷。
这不是通用自然语言评分器：未识别的表达、错误理由、对话中局部理解仍依赖模型并需要人工评估。

## 错误和重试

业务错误为 `{"detail":"可读错误"}`；422 使用 FastAPI 标准 `detail` 数组，前端需兼容两种格式。

| 状态 | 场景 |
| --- | --- |
| 404 | 对象不存在 |
| 409 | 并发冲突 |
| 422 | 空输入、超过长度、非法字段 |
| 502 | 无法连接模型、模型输出错误、协议不兼容 |
| 503 | 缺配置、上游权限/额度/限流问题、数据库异常 |
| 504 | 模型超时 |

## 助理（Personal Agent）

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| GET | `/api/assistant` | `Conversation`（`kind == "assistant"`，标题「助理」，`title_source == "user"`）；首次调用创建，并发安全且全局唯一 |
| POST | `/api/conversations/{conversation_id}/messages/{message_id}/study-suggestions/{suggestion_id}/schedule` | `StudySuggestion[]`（更新后的完整数组） |

- `GET /api/conversations` 与 `recent_conversations` 不包含助理对话；删除或移动到学习空间返回 `409`；GET、发消息、停止、重新生成、切换模型沿用对话接口。
- 助理对话工具为显式白名单：`learning_overview`、`suggest_study`、`agenda_list`、`agenda_add`、`agenda_update`、`session_search`、`memory`、`web_search`、`web_fetch`、`create_page`、`edit_page`、`read_page`、`schedule_list`、`schedule_create`、`schedule_update`；传 `mode` 不放宽；其他角色不提供 `learning_overview`、`suggest_study` 和三个定时任务工具。
- 助理的 `web_fetch` 只能打开本轮 `web_search` 搜到的、或用户自己发来的链接，其余返回失败：它带着全部空间的学情和记忆，不能让网页内容指使它访问任意网址。
- 回复消息新增 `study_suggestions`（默认 `[]`）。`schedule` 接口请求体为 `{"scheduled_date": "YYYY-MM-DD"}`；仅 `status == "complete"` 的回复可操作（否则 `409`），重复点击幂等只创建一个任务，不存在或跨学生/跨对话返回 `404`，早于今天返回 `422`，原学习空间已删除则任务不带 `subject_id`。该知识点或误区已有未完成任务时直接关联那条任务，不重复创建；对应任务被删除或取消后，`task_id` 返回 `null`，可以重新加入。

## 定时任务

到了用户定的时间，助理在后台运行一轮。`Schedule` 含 `id`、`title`、`task`、`repeat`（`once` / `daily` / `weekly`）、`time`（`HH:MM`）、`date`（只有 `once` 有）、`weekdays`（只有 `weekly` 有，1 是周一）、`enabled`、`next_run_at` 和 `last_run`。时间都是电脑的本地时间，不带时区。

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| GET | `/api/schedules` | `Schedule[]`，先跑的在前 |
| POST | `/api/schedules` | 201 `Schedule`；`title` 省略时从 `task` 里截 |
| PATCH | `/api/schedules/{schedule_id}` | `Schedule`；只传要改的字段，`enabled` 停下或恢复 |
| DELETE | `/api/schedules/{schedule_id}` | 204；说过的话留在助理对话里 |
| POST | `/api/schedules/{schedule_id}/run` | `Schedule`；马上跑一次，助理正在回话就先排着 |
| POST | `/api/schedules/seen` | 204；跑过的都算看过了 |

- `last_run` 含 `state`（`pending` 等着跑、`running`、`done`、`silent` 看过了没什么要说、`failed`、`missed` 错过、`stopped`）、`planned_at`、`finished_at`、`error`、`message_id`、`manual`、`seen` 和 `excerpt`（没看过时的开头一段，用于系统通知）。
- 内容或时间不合适（空内容、时间已过、每周没选日子、同时开着超过 20 个）返回 `422` 和原因；不存在或属于其他用户返回 `404`。
- 助理用 `schedule_create` / `schedule_update` 写进任务的链接，只能是用户发来的、搜到的，或任务里原本就有的：到点时任务里的链接算用户给的，可以直接打开。
- 这一轮的用户消息是隐藏的，`system_event.type == "scheduled_task"`，带 `schedule_id`、`title`、`planned_at`；它的回复不能重新生成（`409`）。

## 页面

AI 写的、能反复打开看的 Markdown 内容。`Page` 含 `id`、`title`、`content`、`subject_id`、`conversation_id`（对话已删除为 `null`）、`seq`（读到的版本）、`current_seq`（现在用的版本）和 `versions`（新的在前，每项 `seq`、`note`、`message_id`、`created_at`）。

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| GET | `/api/pages` | 页面摘要数组，用 `excerpt`（开头一段）代替 `content` 和 `versions` |
| GET | `/api/pages/{page_id}?seq=` | `Page`；不带 `seq` 是现在用的版本 |
| PATCH | `/api/pages/{page_id}` | `{"title": "…"}` 改名，返回 `Page` |
| POST | `/api/pages/{page_id}/version` | `{"seq": 2}` 换到这一版，返回 `Page`；后面的版本保留到下一次修改 |
| POST | `/api/pages/{page_id}/conversation` | `{"conversation_id": "…"}`；原对话已删除时接到学习空间的主线，没有空间就新开一段 |
| GET | `/api/pages/{page_id}/export/{docx\|md}?seq=` | 文件；PDF 由界面排版后导出，没有接口 |
| DELETE | `/api/pages/{page_id}` | 204 |

- 发消息和排队消息可以带 `page_id`（说话时正开着的页面），那一轮模型会拿到它的当前内容。
- 流式回复新增两个事件：`tool_writing {name}`（开始写页面或文件，参数还在生成）和 `page {id,title,action,changes,excerpt}`（`action` 为 `created` 或 `edited`）；回复消息相应带 `pages`。
- 不存在或属于其他学生的页面、版本返回 `404`。

## 技能（自定义 Skill）

| 方法 | 路径 | 成功响应 |
| --- | --- | --- |
| GET | `/api/skills` | `{custom_skills, system_skills}` |
| PATCH | `/api/skills/{skill_id}` | 更新后的技能；`subject_id` 传 `null` 改成通用，不传则不变 |
| GET | `/api/skill-writes?after=` | `{writes, cursor}`，`after` 之后 AI 新存或改动的做法；不传 `after` 只返回起点 |

- 技能带 `subject_id`（`null` 为通用）、`use_count`、`last_used_at`、`extends`。空间技能在该空间的主对话和所有支线里都能列出、加载、修改和停用，此时不看 `role`；通用技能按 `role` 决定用在哪类对话。这些字段不进历史版本，恢复旧版本不会改动它们；移动归属也不产生新版本。
- `use_count` 每条回复最多加 1，只计成功读到技能正文的情况，读附件不算；为了修改而读全文也算一次。回复的 `used_skills` 列出其中由 AI 学到的（`{id, name}`），本条回复改动过的不列。
- 删除学习空间时，它的技能保留为通用但自动停用。
- AI 用 `skill_manage` 修改正文只能用 `old_text` / `new_text` 局部替换：`old_text` 须逐字一致且只对应一处；并且必须在同一条回复里更早的一步用 `load_skill` 读过全文，之后正文没有变化。
- `extends` 是内置技能的 ID，表示这条是用户对它的补充：不单独出现在技能目录里，加载那个内置技能或选用对应模式时接在正文后面。每个内置技能在每个范围只有一条，上限 1000 字；只能补充模式类和支线类技能。通用的和空间的都有时一起生效，空间的排在后面。
- AI 存、改、停用技能都要带 `quote`：用户最近 4 条消息里的原话，由代码逐字核对，不含用户引用的 AI 原文；不足 4 个字时要与整条消息一致。同一范围内同名的不重复新建，已停用的在用户重新要求时改写并重新启用。
- 写入直接生效，不需要确认，也不受“写入前确认”开关影响。回复的 `skill_writes` 记录每次写入，可用 `/undo` 撤销。
- 复盘时机：对话空闲 5 分钟、切换到别的对话（两者都要新增至少 3 轮）、每 10 轮，以及支线标记已解决（不限轮数）。普通对话、主线、支线都会复盘，助理对话和初识引导不会。先整理记忆，再判断做法，每次最多存或改一条，`skill_writes` 写到最近一条已完成的回复上。
- 复盘只能改来源对话里用过的技能。用户撤销、停用或删掉过的做法不会自动再学；用户重新启用后恢复。同一对话里的同一句话只用一次。模型给的内容存不了时让它改正一次，仍不行就放弃。
- 复盘的模型调用失败后，隔 10 分钟、30 分钟、2 小时各重试一次；仍未完成的，下次启动 1 分钟后继续。记忆复盘的轮数在成功后才扣除。
- 助理的上下文里带有最近 5 次写入和它们现在的状态，没有代为修改的工具。

## 模型配置

见 `backend/README.md` 和根目录 `.env.example`。仅支持兼容 Chat Completions 且支持
`response_format: {"type":"json_object"}` 的服务；其余协议需要新增适配器。
生产路径没有假模型自动兜底。测试通过注入对话模型或 HTTP MockTransport 完成，不调用真实收费 API。
