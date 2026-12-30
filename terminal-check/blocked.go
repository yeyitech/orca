package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func main() {
	exePath, err := os.Executable()
	if err != nil {
		exePath = os.Args[0]
	}
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(exePath), filepath.Ext(exePath)))
	rigRun := os.Getenv("RIG_RUN")
	if rigRun == "" {
		rigRun = filepath.Dir(filepath.Dir(exePath))
	}
	f, err := os.OpenFile(filepath.Join(rigRun, "blocked.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err == nil {
		_, _ = fmt.Fprintf(f, "%s %s\n", base, strings.Join(os.Args[1:], " "))
		_ = f.Close()
	}
	os.Exit(1)
}
