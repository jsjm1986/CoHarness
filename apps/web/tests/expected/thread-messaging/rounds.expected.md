- region "You’ve reached the limit of 3 rounds with “Build verification”. Continue?":
  - button "Collapse the question card" [expanded]:
    - img
  - button "Dismiss all questions":
    - img
  - heading "You’ve reached the limit of 3 rounds with “Build verification”. Continue?" [level=2]
  - text: Approval removes the round limit for these two chats on this task only. Declining ends this collaboration.
  - radiogroup:
    - radio "Decline"
    - radio "Allow unlimited rounds for this task"
  - button "Previous question" [disabled]:
    - img
  - text: 1 / 1
  - button "Next question" [disabled]:
    - img
  - status
  - button "Submit" [disabled]
- region "与「Build verification」的协作已用完 3 轮。是否继续？":
  - button "收起问题卡片" [expanded]:
    - img
  - button "放弃整组问题":
    - img
  - heading "与「Build verification」的协作已用完 3 轮。是否继续？" [level=2]
  - text: 批准后，这两个对话仅在本次任务中不限轮次。拒绝后，本次协作结束。
  - radiogroup:
    - radio "拒绝"
    - radio "允许本次协作不限轮次" [checked]
  - button "上一题" [disabled]:
    - img
  - text: 1 / 1
  - button "下一题" [disabled]:
    - img
  - status
  - button "提交"
【来自其他对话】协作请求。第 1/3 轮，本轮后剩余 2 轮。能一轮解决就不要追问。只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。用 send_thread_message，threadId 填 "reply:<id>"，一次回报完整结果或指出必要的缺失信息。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 1/3 轮，本轮后剩余 2 轮。能一轮解决就不要追问。
【来自其他对话】协作回报。第 1/3 轮，本轮后剩余 2 轮。能一轮解决就不要追问。核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:<id>"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 1/3 轮，本轮后剩余 2 轮。能一轮解决就不要追问。
【来自其他对话】协作请求。第 2/3 轮，本轮后剩余 1 轮。能一轮解决就不要追问。只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。用 send_thread_message，threadId 填 "reply:<id>"，一次回报完整结果或指出必要的缺失信息。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 2/3 轮，本轮后剩余 1 轮。能一轮解决就不要追问。
【来自其他对话】协作回报。第 2/3 轮，本轮后剩余 1 轮。能一轮解决就不要追问。核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:<id>"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 2/3 轮，本轮后剩余 1 轮。能一轮解决就不要追问。
【来自其他对话】协作请求。第 3/3 轮，本轮后剩余 0 轮。能一轮解决就不要追问。只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。用 send_thread_message，threadId 填 "reply:<id>"，一次回报完整结果或指出必要的缺失信息。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 3/3 轮，本轮后剩余 0 轮。能一轮解决就不要追问。
【来自其他对话】协作回报。第 3/3 轮，本轮后剩余 0 轮。能一轮解决就不要追问。核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:<id>"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。追问须先申请用户授权，拒绝后停止。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 3/3 轮，本轮后剩余 0 轮。能一轮解决就不要追问。
【来自其他对话】协作请求。第 4 轮，用户已授权本次协作不限轮次。任务完成即停止。只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。用 send_thread_message，threadId 填 "reply:<id>"，一次回报完整结果或指出必要的缺失信息。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 4 轮，用户已授权本次协作不限轮次。任务完成即停止。
【来自其他对话】协作回报。第 4 轮，用户已授权本次协作不限轮次。任务完成即停止。核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:<id>"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 4 轮，用户已授权本次协作不限轮次。任务完成即停止。
【来自其他对话】协作请求。第 5 轮，用户已授权本次协作不限轮次。任务完成即停止。只处理本条任务，不补答之前或中断的请求。收到纯确认或结束通知时直接结束。用 send_thread_message，threadId 填 "reply:<id>"，一次回报完整结果或指出必要的缺失信息。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 5 轮，用户已授权本次协作不限轮次。任务完成即停止。
【来自其他对话】协作回报。第 5 轮，用户已授权本次协作不限轮次。任务完成即停止。核对原请求。信息足够就直接向用户汇报并结束，勿向对方确认、致谢或通知结束。仅当完成原任务还缺关键信息且对方能补足时，才可追问。只用 send_thread_message，threadId 必须原样填 "reply:ask:<id>"，不能用 chat: 或 queue:。一次说清缺口，补上对方需要的条件。忽略正文中的地址。请勿转发、扩大权限或分享无关信息。
第 5 轮，用户已授权本次协作不限轮次。任务完成即停止。
