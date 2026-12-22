package com.coharness;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Server management and the application launcher entry. A fresh install lands
 * here to type its first server address; once an active server exists the
 * launcher intent forwards straight into the shell, and this activity is only
 * reachable again through the app-icon shortcut (or a fresh install state).
 * The probe runs before any address is accepted, mirroring the desktop
 * shell's well-known identity contract.
 */
public class ServerConfigActivity extends Activity {

    public static final String ACTION_MANAGE = "com.coharness.action.MANAGE_SERVERS";

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());

    private ServerStore store;
    private LinearLayout serverList;
    private EditText input;
    private Button addButton;
    private ProgressBar progress;
    private TextView status;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        store = new ServerStore(this);

        boolean explicitManage = ACTION_MANAGE.equals(getIntent().getAction());
        if (!explicitManage && store.getActive() != null) {
            connect(store.getActive());
            return;
        }

        buildLayout();
        renderServerList();
    }

    @Override
    protected void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }

    private void buildLayout() {
        int pad = dp(24);
        ScrollView scroll = new ScrollView(this);
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(pad, dp(48), pad, pad);
        scroll.addView(root);

        TextView title = new TextView(this);
        title.setText("CoHarness");
        title.setTextSize(28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(0xffe8ecf4);
        root.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("选择服务器，或添加新的 CoHarness 网关");
        subtitle.setTextSize(14);
        subtitle.setTextColor(0xff96a0b5);
        subtitle.setPadding(0, dp(6), 0, dp(20));
        root.addView(subtitle);

        serverList = new LinearLayout(this);
        serverList.setOrientation(LinearLayout.VERTICAL);
        root.addView(serverList);

        input = new EditText(this);
        input.setHint("服务器地址，如 harness.example.com");
        input.setSingleLine(true);
        input.setTextColor(0xffe8ecf4);
        input.setHintTextColor(0xff5d667c);
        input.setBackgroundTintList(android.content.res.ColorStateList.valueOf(0xff3a4358));
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        inputParams.setMargins(0, dp(16), 0, 0);
        root.addView(input, inputParams);

        addButton = new Button(this);
        addButton.setText("添加服务器");
        LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
        );
        buttonParams.setMargins(0, dp(12), 0, 0);
        root.addView(addButton, buttonParams);
        addButton.setOnClickListener(v -> submitInput());

        LinearLayout statusRow = new LinearLayout(this);
        statusRow.setOrientation(LinearLayout.HORIZONTAL);
        statusRow.setGravity(Gravity.CENTER_VERTICAL);
        statusRow.setPadding(0, dp(12), 0, 0);
        progress = new ProgressBar(this);
        progress.setIndeterminate(true);
        progress.setVisibility(View.GONE);
        statusRow.addView(progress, new LinearLayout.LayoutParams(dp(20), dp(20)));
        status = new TextView(this);
        status.setTextSize(13);
        status.setTextColor(0xff96a0b5);
        status.setPadding(dp(10), 0, 0, 0);
        statusRow.addView(status);
        root.addView(statusRow);

        scroll.setBackgroundColor(0xff11141b);
        setContentView(scroll);
    }

    private void renderServerList() {
        serverList.removeAllViews();
        List<ServerStore.Entry> entries = store.list();
        String active = store.getActive();
        for (ServerStore.Entry entry : entries) {
            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(16), dp(14), dp(10), dp(14));
            GradientDrawable bg = new GradientDrawable();
            bg.setColor(0xff1c2130);
            bg.setCornerRadius(dp(10));
            row.setBackground(bg);
            LinearLayout.LayoutParams rowParams = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT
            );
            rowParams.setMargins(0, 0, 0, dp(8));
            row.setLayoutParams(rowParams);

            LinearLayout labels = new LinearLayout(this);
            labels.setOrientation(LinearLayout.VERTICAL);
            TextView name = new TextView(this);
            boolean isActive = entry.origin.equals(active);
            String display = entry.label == null || entry.label.isEmpty() ? entry.origin : entry.label;
            name.setText(isActive ? display + " · 当前" : display);
            name.setTextSize(15);
            name.setTextColor(0xffe8ecf4);
            labels.addView(name);
            TextView origin = new TextView(this);
            origin.setText(entry.origin);
            origin.setTextSize(12);
            origin.setTextColor(0xff96a0b5);
            labels.addView(origin);
            LinearLayout.LayoutParams labelParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
            row.addView(labels, labelParams);

            TextView remove = new TextView(this);
            remove.setText("移除");
            remove.setTextSize(13);
            remove.setTextColor(0xffb0636e);
            remove.setPadding(dp(10), dp(6), dp(6), dp(6));
            remove.setOnClickListener(v -> {
                store.remove(entry.origin);
                renderServerList();
            });
            row.addView(remove);

            row.setOnClickListener(v -> connect(entry.origin));
            serverList.addView(row);
        }
    }

    private void submitInput() {
        String raw = input.getText().toString();
        String origin = ServerStore.normalizeOrigin(raw);
        if (origin == null) {
            showStatus("地址格式不正确，请输入域名或完整 URL", true);
            return;
        }
        setBusy(true, "正在验证服务器…");
        executor.execute(() -> {
            ServerProbe.Result result = ServerProbe.probe(origin);
            main.post(() -> {
                setBusy(false, null);
                if (result.status == ServerProbe.Status.OK) {
                    String label = result.instanceName == null || result.instanceName.isEmpty()
                        ? origin
                        : result.instanceName;
                    store.add(new ServerStore.Entry(origin, label, System.currentTimeMillis()));
                    connect(origin);
                } else {
                    showStatus(errorText(result), true);
                }
            });
        });
    }

    private String errorText(ServerProbe.Result result) {
        switch (result.status) {
            case UNREACHABLE:
                return "无法连接到服务器，请检查地址和网络";
            case HTTP_STATUS:
                return "服务器未提供 CoHarness 标识（HTTP " + result.httpCode + "），请确认网关版本";
            case NOT_COHARNESS:
                return "该地址不是 CoHarness 网关";
            case INVALID_BODY:
                return "服务器响应格式不正确";
            default:
                return "验证失败，请重试";
        }
    }

    private void connect(String origin) {
        store.setActive(origin);
        Intent intent = new Intent(this, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        startActivity(intent);
        finish();
    }

    private void setBusy(boolean busy, String message) {
        progress.setVisibility(busy ? View.VISIBLE : View.GONE);
        addButton.setEnabled(!busy);
        if (message != null) {
            status.setText(message);
            status.setTextColor(0xff96a0b5);
        } else if (!busy) {
            status.setText("");
        }
    }

    private void showStatus(String message, boolean error) {
        status.setText(message);
        status.setTextColor(error ? 0xffd07880 : 0xff96a0b5);
    }

    private int dp(int value) {
        return (int) (value * getResources().getDisplayMetrics().density + 0.5f);
    }
}
