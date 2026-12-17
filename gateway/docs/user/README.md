# CoHarness User Guide

English | [中文](README.zh.md)

This guide is for people who use CoHarness every day. It explains the core concepts of the web interface and how to get work done with it. The sections follow the order you will encounter them in real life: understand the space model first, finish your first conversation, then explore collaboration, documents, and workspaces. Key steps come with short screen recordings so you can follow along on your own screen.

If you administer the deployment, also read the [Admin console guide](../admin/README.md). It explains where accounts, permissions, models, and quotas come from; this guide stays in the user's perspective — what you can do and how to do it.

## Contents

- [1. Meet the interface](#interface)
- [2. Core concepts: spaces, workspaces, sessions](#concepts)
- [3. Quick start: from sign-in to your first conversation](#quick-start)
- [4. Personal space: your private workbench](#personal-space)
- [5. Project spaces: working with your team](#project-space)
- [6. Workspaces: the file boundary of a session](#workspaces)
- [7. Session details: modes, models, and usage](#session-details)
- [8. Document management](#documents)
- [9. Plugins and settings](#plugins-settings)
- [10. Frequently asked questions](#faq)

<a id="interface"></a>

## 1. Meet the interface

After signing in you land on the workbench. The interface has three regions:

- **Left sidebar**: the "New session" button and the plugin entry at the top; the workspace list in the middle, with each workspace's sessions ordered by time underneath; and at the bottom the space entry (showing the space you are in, such as "Personal"), Documents, Settings, and Sign out.
- **Center area**: the conversation content. With no session selected it shows the welcome page, where you can describe a task in the input box to start a new session.
- **Top toolbar**: the current session title, the Chat/Trajectory toggle, the conversation sharing scope, and three dropdowns — workbench, workspace, and mode.

The space entry at the bottom left is the key to the whole product. Clicking it opens the **Space center**, where you switch between your personal space and project spaces, manage projects you created, and handle invitations.

![Sign-in and the space center](https://jsjm1986.github.io/CoHarness/assets/user-login-tour.gif)

<a id="concepts"></a>

## 2. Core concepts: spaces, workspaces, sessions

Before diving in, build a three-layer mental model; everything else will fall into place.

### Spaces: the outer boundary of everything you do

A space is the outermost container in CoHarness, and it comes in two kinds:

- **Personal space**: a private area visible only to you. Your sessions, documents, and plugin configuration belong to you alone — nobody else can see them, including administrators and project teammates. It is the right place for personal notes, drafts, and private exploratory work.
- **Project space**: a collaborative area shared by team members. Conversations in a project are visible to members by default, project documents are available to everyone, and the team collaborates around the same project files. Projects can be created by an administrator, or by you with invitations to colleagues.

You are in exactly one space at any time. The bottom-left corner shows the name of the current space, and switching happens in the space center. Spaces are fully isolated: personal sessions never appear in a project, and a project never inherits your personal documents.

### Workspaces: the file directory a session operates in

A workspace is a concrete file directory — the boundary within which the agent reads and writes files and runs commands. Every session belongs to a workspace: the agent's output, whether a weekly report or a code change, lands in the workspace's files. In your personal space you can pick any folder under your home directory; a project space's workspace is usually the project folder itself.

### Sessions: one collaboration with the agent

A session is a continuous conversation with the agent around one task. You can ask it to read files, write documents, run commands, or research. Sessions are saved under their workspace, ordered by time, ready to reopen and continue. Below each reply you will see the usage of that turn (tokens, cache hit rate, elapsed time), which helps you keep track of cost.

In one sentence: **inside a space, you pick a workspace and start sessions**.

Sessions themselves cannot be deleted — this is deliberate: conversation records are an asset for collaboration and retrospection. Sessions you no longer need can be **archived** (from the menu on the session's sidebar entry); archived sessions disappear from the list and can always be recovered under "All sessions (show archived)". The same menu also offers **pin** (keep an important session at the top of the list) and **fork** (copy the conversation from a point into a new branch, so you can try different directions without affecting the original).

<a id="quick-start"></a>

## 3. Quick start: from sign-in to your first conversation

### Signing in

Open the deployment address and enter the account and password your administrator created for you. If you are asked to change the password at first sign-in, follow the prompt and set your own.

### Starting your first conversation

Click "New session" at the top left, describe what you want in natural language in the input box, and press Enter. The agent streams its reply and then shows "Completed" together with the usage of that turn.

![Your first conversation](https://jsjm1986.github.io/CoHarness/assets/user-first-chat.gif)

If the input box asks you to choose a workspace first, no file directory is selected yet — follow [choosing a workspace](#workspaces).

<a id="personal-space"></a>

## 4. Personal space: your private workbench

The personal space is the default starting point and the home of most everyday tasks.

**Privacy is the first design principle.** Session content, documents, and drafts in your personal space are visible to you alone. Teammates cannot see them, project members cannot see them, and administrators cannot read the content of conversations in progress either (the only exception is sessions you archive yourself — see the [FAQ](#faq)). You can safely use it for unshaped ideas, personal notes, and sensitive drafts.

Good things to do in your personal space:

- Write weekly reports, summaries, and draft proposals;
- Ask the agent to organize material in your home directory (personal folders like "work notes");
- Exploratory attempts — if you dislike the result, archive the session and nobody is affected;
- Manage personal documents (see [Document management](#documents)).

Your personal space runs on your own runtime. When you enter for the first time or return after a long break, the workbench needs a few seconds to tens of seconds to connect to the runtime — this is normal.

<a id="project-space"></a>

## 5. Project spaces: working with your team

Project spaces are the heart of collaboration in CoHarness. Inside a project, members work together around shared files and shared conversations.

### Entering a project space

Click the space entry at the bottom left to open the space center, then pick the target project in the "Projects" group. Switching takes a few seconds — the system is connecting to or waking up the project's runtime, and progress is shown live.

![Switching to a project space](https://jsjm1986.github.io/CoHarness/assets/user-switch-space.gif)

If your current input box holds an unsent draft when you switch, the system will offer to open the target space in a new tab so your draft stays intact.

### Conversations in a project are shared

The essential difference from the personal space is conversation visibility. Every conversation in a project has a sharing scope:

- **Project public**: all project members can view and participate — the project's default and the foundation of collaboration. Others can read the entire interaction and continue asking questions in the same conversation.
- **Only me**: only the creator can view it. Useful for explorations you do not want to share yet inside a project.

The creator adjusts the scope in the "Sharing" menu at the top of the conversation. Two rules apply: only the creator can change it; and once other members have participated, the conversation can no longer be changed to "Only me" — the content has already been visible to collaborators, and clawing it back would mislead expectations.

### Reading and joining teammates' conversations

The project sidebar lists every public conversation under the project workspace, including those created by teammates. Open any of them to read the complete interaction, and use the input box at the bottom to continue — your messages become part of the conversation, and the header shows all participants.

![Reading a teammate's conversation](https://jsjm1986.github.io/CoHarness/assets/user-collab-view.gif)

The intent behind this design: project knowledge should not scatter across everyone's private sessions. How a decision was made, what the agent suggested, which pitfalls were hit — all of it settles into project conversations, and new members can read it back at any time.

### Project members and invitations

Project membership decides who can enter the space:

- **Read-write (rw)**: can view and participate in the project's conversations and files — the role for most members.
- **Read-only (ro)**: can view project content but cannot start conversation actions. Suitable for people who need visibility without hands-on work.

If you created the project yourself, you are its owner and can invite colleagues through "Space center → Manage spaces → Invite members". An invitation takes effect only after the recipient accepts it under "Invitations and pending items". The owner cannot be removed and must keep read-write permission. For projects created by an administrator, membership is maintained in the admin console.

### Project documents

Project spaces have their own document area, fully isolated from personal documents. Project documents are visible to all members and are the right place for team-shared material (see [Document management](#documents)).

<a id="workspaces"></a>

## 6. Workspaces: the file boundary of a session

Every session runs inside a workspace. The workspace decides which files the agent "can touch": it may read and write files and run commands inside it, but never outside.

On first use the input box will prompt you to choose a workspace. Clicking it opens the directory picker: the left column shows location layers (the entry labeled "主目录" is your personal home directory — the label comes from the server and currently always appears in Chinese; project folders appear directly at the top level), and picking one shows its content in the right column. Step into the target folder level by level, then click "Open".

![Choosing a workspace](https://jsjm1986.github.io/CoHarness/assets/user-workspace-select.gif)

The picker offers two more conveniences: **New folder** (create a clean directory as the workspace while browsing) and **Show hidden files** (for working with dot-directories).

Once chosen, the workspace is remembered and new sessions reuse it. You can keep several workspaces: clicking the workspace name in the top toolbar lists existing ones for quick switching, and "Add workspace…" opens the picker again to add another. The sidebar organizes sessions by workspace, so you can always see the history under each one.

The "Workspace write" control at the bottom left of the input box is the permission mode of the current session — it decides whether the agent needs your confirmation before changing files. The default mode for new sessions can be adjusted in "Settings → General → Permissions".

<a id="session-details"></a>

## 7. Session details: modes, models, and usage

### Modes (agent presets)

The mode selector in the top toolbar decides which **agent preset** the current session uses — a preset is a packaged configuration of how the agent works. Among the built-in presets, "Standard mode" hands tools to the model directly and fits most tasks, so it is the default; your deployment may offer further presets (for example a PTC mode where the model organizes tool calls with code, or a minimal mode that works only through terminal commands), and administrators or you yourself can configure additional ones — all of them appear in the same menu. The mode is chosen per session: pick it before a session starts, and switching the selector does not affect conversations already under way.

### Models

The bottom-right of the input box shows the model in use. Click it to open the model menu and switch. Which models you see depends on the organization's configuration and your own model registrations — if the organization does not offer a model you want, you can register your own API key in Settings ("bring your own key"); the organization only audits the registration events and never sees the key itself.

![Models and modes](https://jsjm1986.github.io/CoHarness/assets/user-model-mode.gif)

### Usage and cost awareness

Below each agent reply you will find the usage statistics of that turn: tokens consumed, cache hit rate, and elapsed time. The bottom of the conversation shows cumulative rounds and speed. These numbers help you and your administrator understand cost — the organization tracks monthly usage quotas and sends reminders at 80% and 100%, but reminders never interrupt your work.

### Chat and trajectory

At the top of a conversation there are two tabs: Chat and Trajectory. Chat is the familiar question-and-answer view; Trajectory shows the agent's execution step by step — which files it read, which commands it ran, and how it reasoned along the way. When you wonder "why did it answer that", the trajectory is the most direct window.

<a id="documents"></a>

## 8. Document management

Click "Documents" at the bottom of the sidebar to open document management. Documents are files persisted independently of sessions: sessions are the process, documents are the sediment.

The left side organizes by scope:

- **Personal documents**: visible only to you, stored in your personal space.
- **Project spaces**: one entry per project you participate in, labeled with your permission (such as "editable"). Project documents are shared by members.
- **All accessible documents**: a cross-scope summary view showing metadata only.

![Document management](https://jsjm1986.github.io/CoHarness/assets/user-documents.gif)

Common operations:

- **Upload documents**: upload local files into the current scope. Uploaded documents can be read by the agent directly — no need to paste the same content into the chat again.
- **Preview and add to conversation**: click a document to preview it on the right; "Add to conversation" attaches a reference to the current session draft so the agent works on top of it.
- **New folder**: organize directory structure inside a scope.
- **Trash**: deleted documents go to the trash first and can be restored; emptying the trash deletes them permanently.
- **History**: the change record of documents.

A typical pattern: upload long-lived reference files like product material and glossaries to your personal documents, then simply say "refer to my product glossary" in any session, and the agent can find and use it.

<a id="plugins-settings"></a>

## 9. Plugins and settings

**Plugins** extend what the agent can do. The "Plugins" entry in the sidebar shows the plugins installed, enabled, and configured for the current runtime. Note that plugin scope is per-runtime: the personal space is labeled "personal runtime — affects only your sessions", which means adjustments you make there apply to your own sessions and never to other project members. Enabling and disabling plugins requires a qualification granted by an administrator — if the controls are unavailable, your account does not have it yet; ask your administrator. Plugins run with your permissions, so only install plugins from sources you trust.

**Settings** sits at the bottom of the sidebar, applies to your account, and does not depend on which space you are in. It is organized into sections:

- **General**: the default agent preset and permission mode for new sessions, interface language, appearance (light/dark/system), font size, and how much detail work steps show;
- **Models**: register your own model API keys ("bring your own key"). Once registered they can be picked in the session's model menu; the organization audits registration events but never sees the key content;
- **Built-in plugins** and **Agent presets**: inspect built-in capabilities and tune preset details;
- **Archived sessions**: manage your archived conversations.

<a id="faq"></a>

## 10. Frequently asked questions

**Q: Can my teammates see my personal-space conversations?**
No. Personal-space content is visible to you alone — neither teammates nor project members can see it, and this is a hard boundary of the product. Administrators likewise cannot read the content of conversations in progress during routine management; the single exception to be aware of is that sessions you archive enter the organization's unified archive management, where administrators can view archived content item by item (for recovering mistakenly deleted content, compliance retention, and similar administrative needs).

**Q: I started a conversation in a project that I don't want to share. What now?**
If no other member has participated yet, the creator can switch it to "Only me" in the sharing menu. Once others have participated it cannot be taken back, so sensitive exploration is best done in your personal space from the start.

**Q: Why does switching to a project space take a moment?**
Each space runs on its own runtime. Switching means connecting to or waking the target runtime, and waking a dormant runtime takes longer. The progress indicator shows the current stage; contact your administrator only if it stays unresponsive.

**Q: Can the agent modify files outside my workspace?**
No. File operations are strictly confined to the workspace directory. If an action exceeds what the current permission mode allows, the system asks for your confirmation before running it.

**Q: What is the difference between uploading a document and pasting content directly?**
Documents are persistent: upload once and every later session can reference them, without repeated pasting — and project documents can be shared with the whole team. Paste for one-off content; put long-lived material into documents.

**Q: Why can't I see some models?**
Available models are authorized by the organization. If you need a model the organization does not provide, register your own API key in Settings; if you believe an organization model should be open to you, ask your administrator to adjust the authorization.

**Q: Will I be blocked after a usage reminder?**
No. Quota reminders exist so you and your administrator stay aware of cost; the system keeps working at the threshold. Whether to adjust the quota is the administrator's call.
