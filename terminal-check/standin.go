package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func appendLine(path, line string) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_, _ = f.WriteString(line)
	_ = f.Close()
}

func postHook(rigRun, name string, payload map[string]any) {
	port := os.Getenv("ORCA_AGENT_HOOK_PORT")
	if port == "" {
		return
	}
	body, err := json.Marshal(map[string]any{
		"paneKey":     os.Getenv("ORCA_PANE_KEY"),
		"launchToken": os.Getenv("ORCA_AGENT_LAUNCH_TOKEN"),
		"tabId":       os.Getenv("ORCA_TAB_ID"),
		"worktreeId":  os.Getenv("ORCA_WORKTREE_ID"),
		"env":         os.Getenv("ORCA_AGENT_HOOK_ENV"),
		"version":     os.Getenv("ORCA_AGENT_HOOK_VERSION"),
		"payload":     payload,
	})
	if err != nil {
		return
	}
	req, err := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%s/hook/%s", port, name), bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Orca-Agent-Hook-Token", os.Getenv("ORCA_AGENT_HOOK_TOKEN"))
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	code := 0
	if err == nil {
		code = resp.StatusCode
		_ = resp.Body.Close()
	}
	appendLine(filepath.Join(rigRun, "hooks.log"), fmt.Sprintf("%d %s\n", code, name))
}

func main() {
	exePath, err := os.Executable()
	if err != nil {
		exePath = os.Args[0]
	}
	if real, err := filepath.EvalSymlinks(exePath); err == nil {
		exePath = real
	}
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(exePath), filepath.Ext(exePath)))
	rigRun := filepath.Dir(filepath.Dir(exePath))

	paneFlag := ""
	if os.Getenv("ORCA_PANE_KEY") != "" {
		paneFlag = "yes"
	}
	acctFlag := ""
	if os.Getenv("XDG_DATA_HOME") != "" {
		acctFlag = "yes"
	}
	appendLine(filepath.Join(rigRun, "calls"), fmt.Sprintf("%s pane=%s acct=%s\n", base, paneFlag, acctFlag))

	if len(os.Args) > 1 && os.Args[1] == "--version" {
		fmt.Println("1.0.0")
		return
	}
	if os.Getenv("ORCA_PANE_KEY") == "" {
		return
	}

	sid := "f09f1ce1-826e-4aed-8f01-1efd6ca911b5"
	if strings.HasPrefix(base, "opencode") {
		sid = "ses_ca7888ffce2361de710c60f2bc"
	}

	xdg := os.Getenv("XDG_DATA_HOME")
	xdgNorm := strings.ToLower(filepath.ToSlash(xdg))
	acct := "system"
	if strings.Contains(xdgNorm, "/aaaaaaaa-") {
		acct = "A"
	} else if strings.Contains(xdgNorm, "/bbbbbbbb-") {
		acct = "B"
	}

	store := xdg
	if store == "" {
		home := os.Getenv("USERPROFILE")
		if home == "" {
			home = os.Getenv("HOME")
		}
		store = filepath.Join(home, ".local", "share")
	}
	_ = os.MkdirAll(store, 0o700)

	markerPath := filepath.Join(store, base+"-"+sid)
	prior := "none"
	if raw, err := os.ReadFile(markerPath); err == nil {
		if trimmed := strings.TrimSpace(string(raw)); trimmed != "" {
			prior = trimmed
		}
	}

	_ = os.WriteFile(filepath.Join(rigRun, base+".handle"), []byte(os.Getenv("ORCA_TERMINAL_HANDLE")), 0o600)

	rec, err := json.Marshal(map[string]any{
		"prior":   prior,
		"t":       time.Now().Unix(),
		"agent":   base,
		"pane":    os.Getenv("ORCA_PANE_KEY"),
		"account": acct,
		"leak":    os.Getenv("ORCA_DATA_ACCOUNT_ID"),
		"argc":    len(os.Args) - 1,
		"pid":     os.Getpid(),
	})
	if err == nil {
		appendLine(filepath.Join(rigRun, "starts.jsonl"), string(rec)+"\n")
	}

	fmt.Printf("%s stand-in, account %s\n", base, acct)
	fmt.Printf("args: %s\n", strings.Join(os.Args[1:], " "))
	if prior != "none" {
		fmt.Printf("conversation found: %s\n", prior)
	} else {
		fmt.Println("new conversation")
	}
	_ = os.WriteFile(markerPath, []byte("blue\n"), 0o600)

	if strings.HasPrefix(base, "opencode") {
		postHook(rigRun, base, map[string]any{"hook_event_name": "SessionBusy", "sessionID": sid})
		postHook(rigRun, base, map[string]any{"hook_event_name": "SessionIdle", "sessionID": sid})
	} else {
		postHook(rigRun, base, map[string]any{"hook_event_name": "UserPromptSubmit", "session_id": sid, "prompt": "remember blue"})
		postHook(rigRun, base, map[string]any{"hook_event_name": "Stop", "session_id": sid})
	}

	scanner := bufio.NewScanner(os.Stdin)
	for scanner.Scan() {
		fmt.Printf("pong %s\n", strings.TrimRight(scanner.Text(), "\r"))
	}
}
