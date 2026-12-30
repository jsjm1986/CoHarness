# Cross-chat messaging

English | [中文](cross-chat.zh.md)

You might spend weeks building a plugin in one chat, then use it every day in another workspace. The chat that built it knows why you chose that design and which alternatives failed. The chat that uses it knows exactly which step cost you an extra half hour today.

**Cross-chat messaging lets you draw on both histories.** From the chat where you hit a problem, ask to work with the chat that originally handled it. Each can use its own discussions, workspace and permissions to work on the same question. You can leave the histories separate and skip relaying messages between windows.

Think about a project of your own. **Which chat knows what you’re trying to finish? Which one knows the piece you’re missing?** Start in the first and ask it to involve the second. The examples below use sample data from a fictional training event.

## Ask a question or request a change?

**For an answer**, ask something like “What field did Check-in API agree to use for check-in status?” A read-only side conversation answers from the other chat’s history through its last finished turn. The backend can keep editing code or running tests. Neither your question nor the reply enters its main conversation. You see the reply where you asked.

The side conversation cannot inspect work in progress or run commands. Follow-ups use the same history. If a test is running, asking “Did that test pass?” can only tell you about previously recorded results. Ask again once the current work finishes for an updated answer.

**For a change**, name the chat and say what to do. For example, “Ask Check-in API to fix duplicate check-ins and add a test.” If the name identifies one chat, the task queues in its main conversation. Its usual permissions and approvals still apply.

If you need to choose a chat, check the recipient and proposed task before selecting it. If the request is unclear or the agent proposes moving from a consultation to a change, you’ll see a confirmation first. Declining keeps the change from being sent. Approving extra rounds only extends this exchange. It grants no write access.

**Which chat can edit files for you?** Suppose you can edit the project. From your personal space, ask the project chat **you created** to update a file. It can edit only files it already has permission to change in its workspace. If a teammate created the chat, you can exchange information within that shared project when both of you opt in. You can’t use their chat to edit files. Their personal chats never appear in search.

A forwarded change can add a test file. To run it or delegate work, open the target chat and give that instruction there.

## Improve a plugin you use

The day before the event, one of two attendees with the same name changes employers. “Badge desk” knows you only need to reprint badge 017. Badge 042 is fine. But your badge plugin exports all 180 badges every time, leaving you to find the one that changed.

This will happen again. You want everyone using the plugin to be able to reprint a single badge next time. These chats are in different workspaces within one space. Open **Settings → Cross-chat messaging**, enable **My chats in other workspaces**, then return to “Badge desk”.

> Send a feature request to “Badge plugin”. When one person changes employers, I want to reprint just that badge. Selecting by name went wrong last time. Ask for a proposal that fits the existing design. Use this sample batch to work out how to test it. Don’t publish anything yet.

“Badge plugin” can pick up where the earlier design discussion left off. It knows filtering by name selected both people. It also knows the plugin already keeps a unique registration ID for each attendee. It proposes exporting selected IDs. “Badge desk” can check that idea against the actual job.

![The development chat suggests registration IDs and the user chat proposes testing both badge 017 and the full batch](cross-chat-plugin.png)

**Requesting a change, implementing it and using it are separate steps.** If the proposal works, ask the development chat to implement it and add a test. Run the test from that chat. Once the new version is available to “Badge desk”, repeat the reprint there. Check that only 017 appears and the full batch still follows seating order. Sending a request doesn’t update the running plugin.

> Ask “Badge plugin” to implement reprinting one badge by registration ID and add a test for attendees with the same name. Hold off on publishing.

![Badge plugin in the Plugins workspace and Badge desk in Event operations are collaborating](cross-chat-workspaces.png)

## Check another project’s progress

You’re building the check-in page. The backend is under development in another project space. You need to decide what to connect today. “Almost done” doesn’t tell you which feature you can test. Ask your frontend chat to contact the chat that has been working on the API.

> Ask “Check-in API” how far the list and undo features have come. Which can we connect today? What’s blocking the other, and when do you expect we can test it together? Use the answer to update today’s frontend plan.

![The backend says the list is ready and Undo needs permissions, so the frontend adjusts its plan](cross-chat-progress.png)

You can connect the list to real data today and use sample data for the Undo button. Wednesday afternoon is an estimate. Check that permissions are in place before testing. If there’s no reliable date, ask what needs to happen and who’s handling it so you know when to check back.

If both chats are yours in different spaces, the spaces must be on the same computer. Enable **My chats in other spaces** on both sides. If a colleague created the backend chat, work within the same project space through a shared chat you can post in. Both of you must enable **Other members’ chats in the same project**.

## Test both sides together

### Agree on behavior and the API before building

After someone undoes a check-in, is the registration still valid? Can they check in again? The frontend chat may have the original product discussion. The backend chat knows what the API supports. Have them compare notes before you build the button.

> Check with “Check-in API” that undoing a check-in preserves the registration and allows another check-in. Ask for a sample request and response. Check how the page handles success, missing permissions and repeated clicks. List what each side still needs to build and bring any open policy questions back to me.

For example, if the only available API cancels the registration, using it would cost the attendee their place. Ask the backend chat to assess adding an undo action while the frontend chat clarifies the difference between the two actions on the page.

### Reproduce a problem with the same test record

Suppose you select “Undo check-in” and see a success message, but after a refresh the page still says “Checked in”. Tell your frontend chat what you observed. You don’t have to guess which side needs a fix.

> Work with “Check-in API” on the same test registration. Check what the page sends and reads after a refresh. Ask the backend to check what it stored and returned. Find the first mismatch and repeat the test together after the fix. Use test data only.

For example, the backend may have saved “Not checked in” while the list still returns the old status. With the appropriate permissions, the backend chat can correct the list query. The frontend chat can then retry the same record. **The API returns “Not checked in” and the refreshed page shows “Not checked in”.** That verifies the fix where the user experienced the problem.

## Use data from another workspace

After the event, “Event recap” in the Event operations workspace knows 144 people attended and remembers how you wrote the last report. “Registration totals” in the Registration workspace knows which signups were cancelled or duplicated.

> Ask “Registration totals” for the valid count for Saturday morning. Just the number. Calculate attendance and update the recap in our usual format.

![Registration totals returns 180 and Event recap calculates 80% attendance, up 5 percentage points](cross-chat-attendance.png)

The other chat only needs to return one number, 180. Your current chat can divide 144 by 180 to get 80% and compare it with last time’s 75%. The full roster can stay in its original workspace.

### When two tasks just need to take turns

Two tasks are scheduled to use one phone at 9 a.m. and 9:30 a.m. To prevent simultaneous use, enter the same name, such as `phone:01`, under **Rules → Shared resources** for both tasks. On the same managed computer and execution target, the second task waits for the first to finish and hand over the phone. You can leave cross-chat messaging off for this.

If you also want to know whether a problem found during the morning phone tests affects today’s release, ask “Release review” to get the findings from “Phone tests” and assess the impact.

## Try it yourself

You’re planning an 8 a.m. trip, and the platform number is in another chat. Ask the chat planning the trip to get it for you.

### 1. Prepare two chats

“Shuttle desk” and “Trip plan” are example names. Use two of your own regular chats in the same workspace. The default settings work for this exercise.

Choose **New Session** and send “Please remember that today’s shuttle leaves from platform 7.” Wait for a reply. Open that chat’s menu in the sidebar, choose **Rename**, enter “Shuttle desk” and confirm.

![The Rename session dialog with Shuttle desk entered and the Rename button at the bottom right](cross-chat-rename.png)

Start another chat in the same workspace and send “Help me plan a trip leaving at 8 a.m.” Name it “Trip plan” and stay in this chat.

### 2. Ask where you need the answer

In “Trip plan”, send the message below. Say **who to ask, what to ask and what to bring back**.

> Ask “Shuttle desk” which platform the shuttle leaves from today. I only need the platform number.

When you give a full title and there’s a single unambiguous match, the message can go straight through. You don’t need an ID or a special prefix.

![The Trip plan composer asks Shuttle desk for just the platform number](cross-chat-composer.png)

### 3. See who’s working together

Both chats show **Read-only** in the sidebar while checking the platform. For a task in the main chat, they show **Collaborating**. For a quick exchange, the badges may disappear almost immediately.

![Trip plan and Shuttle desk both show Read-only in the sidebar](cross-chat-rows.png)

To check who’s involved, hover over **Read-only** or **Collaborating** at the top of either chat. You can also click the badge or press Tab to focus it. The tooltip shows the other chat’s full title and the current round. **Round 1/3** means this is the first of up to three automatic rounds. On a phone, look above the message box.

![Hovering over Read-only in Trip plan shows Shuttle desk and Round 1/3](cross-chat-title.png)

### 4. Read the answer in the original chat

Look for **Reply from another chat** in “Trip plan”. Once you have “platform 7”, you’re done. You can say “Put the departure time and platform in a short announcement.” If you only see a delivery confirmation, the other chat may still be working.

![Reply from another chat says today’s shuttle leaves from platform 7](cross-chat-reply.png)

Once the exchange starts, follow-ups and replies stay with the original chats. You can rename either one, even if a different chat later takes its old name.

## If you forget the title

> Ask the chat in the other space that handles staff transport where to board today. I think “shuttle” was in the title.

You can describe the job in your own words. The agent recommends matches from a limited set of chat titles and space names you’re allowed to contact. It doesn’t read other chats’ messages to make these recommendations. The list may be incomplete.

For a partial title or duplicate names, check **the proposed message** at the top, then the space and chat below. Here, Release is the space and “Shuttle desk” is the chat. Even with one suggestion, select it and choose **Submit**. If the recipient or message looks wrong, choose **Skip** and clarify your request.

![The question card previews the message and offers Shuttle desk in the Release space](cross-chat-choice.png)

**If there’s no match**, you can supply one more clue from the title. Enter “Shuttle” for the trip or “Build” for a release check, then choose **Submit**. You still choose the recipient after giving a clue. If nothing fits, check the exact title and space in the sidebar.

![The agent asks for a word from the missing chat’s title before sending a question about a build](cross-chat-clue.png)

If the agent suggests contacting another workspace or space on its own, it shows you the recipient and proposed message first. Choosing **Send message** and submitting approves that message only. Searching, giving clues and choosing a recipient cost no rounds.

## Which switch to use

Open **Settings → Cross-chat messaging**. Check **Enable cross-chat messaging** first. A space can be your private environment or a project environment shared with members. Each space can contain several workspaces. Choose the switch that fits where your two chats live.

- **Your chats in the same workspace** can communicate by default. This covers the practice exercise.
- **My chats in other workspaces** connects your work within one space. For example, a chat in Weekly reports can ask one in Engineering for an update.
- **My chats in other spaces** lets a personal chat reach a chat you created in a project space. Both spaces must be on the same computer. Enable this option in both and make sure you can post in both.
- **Other members’ chats in the same project** applies only to shared project chats you can post in. You and the chat creator must both opt in. Your personal space has no individual override for this option.

In the example below, the shuttle chat is in another space, so only **My chats in other spaces** is enabled in addition to the main switch. Select the image to view it at full size.

![Cross-chat messaging account defaults allow other spaces, with other workspaces and other members turned off](cross-chat-settings.png)

### Who does a change affect?

- **Account defaults** apply wherever you haven’t changed that option for a particular space.
- **This space** changes only your own settings here. Choose **Use account default** next to an option to reset it.
- **Project limits** are set by project managers. Turning an option off blocks it for all members. Allowing it again lets each person choose. If you see **Limited by project**, changing your account default cannot lift that restriction.

Some standalone installations show only the options available in that environment. If you don’t see space controls, check whether your installation offers personal and project spaces.

## When rounds run out

**One request and its reply make one round.** Asking for the platform and getting “7” uses one round. A follow-up is only needed if essential information is missing. Scheduled tasks waiting for a phone or handing it over don’t use rounds.

Enter a whole number from 1 to 64 under **Automatic rounds** and choose **Save**. The default is 3. The lower effective limit applies. If one side allows 3 and the other 2, the chats can complete up to 2 rounds automatically.

Suppose “Build verification” still needs to check one important result after round three. Only when both sides enable **Ask for approval at the limit** can the agent ask to continue. If either side turns it off, the exchange stops at the limit.

![After three rounds with Build verification, you can decline or allow unlimited rounds for this task](cross-chat-approval.png)

- Select **Decline** and submit to end the collaboration. Closing the card or leaving it unanswered also blocks the next round.
- Select **Allow unlimited rounds for this task** and submit to let these two chats finish the task. Other tasks keep their limits. An agent cannot restart the same task to bypass the limit.

## Who can see the messages?

Each personal space is private. You cannot contact someone else’s personal space. Anyone who can view a shared chat can read messages sent there. Readers of your current chat may also see suggested titles, space names and replies. Check the audience on both sides before asking about anything sensitive, and request only what you need.

The **Read only** preset controls what the agent can do and still allows chat. Each agent keeps its own permissions. A **project viewer** can read shared chats but cannot post in them.

You’re contacting the main chats you can see. Subagents and internal members of an Agent Team are never recipients, even if their names match.

## If no reply arrives

A consultation needs at least one finished turn. If the chat is still working on its first answer, wait for that answer before asking again. The question stays out of the busy main chat.

1. **Can’t find the chat?** Check its name, workspace, space and computer, then check messaging settings and posting permissions on both sides. For another member’s chat, make sure it’s shared in the same project.
2. **Is the other chat closed?** You can leave its tab closed. Searching won’t start its runtime. Sending can wake a runtime that stopped after being idle. If someone stopped it manually, start it first. A failed startup won’t resend the message automatically. Confirm that sending failed before trying again.
3. **Delivered but no result?** The other chat may be busy, or one of the chats may be waiting for your input. Answer any pending questions before sending the same request again.
