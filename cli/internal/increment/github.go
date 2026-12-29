package increment

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"

	"github.com/techreloaded-ar/ARchetipo/cli/internal/iox"
)

// GitHub uses the user's installed gh CLI, never a token stored by ARchetipo.
// readAPI replaces `gh api` in tests; nil means the real gh.
type GitHub struct {
	readAPI func(ctx context.Context, dir, host, endpoint string) ([]byte, error)
}

func gh(ctx context.Context, dir string, args ...string) ([]byte, error) {
	return ghInput(ctx, dir, "", args...)
}

func ghInput(ctx context.Context, dir, input string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Stdin = strings.NewReader(input)
	cmd.Dir = dir
	raw, err := cmd.CombinedOutput()
	if err != nil {
		return nil, iox.NewConnector(iox.CodeConnectorBackend, "GitHub: "+strings.TrimSpace(string(raw)), "check gh authentication and repository access", err)
	}
	return raw, nil
}
func (GitHub) Find(ctx context.Context, dir, branch, base string) (*PullRequest, error) {
	raw, err := gh(ctx, dir, "pr", "list", "--head", branch, "--base", base, "--state", "all", "--json", "url,number,state,headRefOid,body")
	if err != nil {
		return nil, err
	}
	var prs []struct {
		PullRequest
		Body string
	}
	if err = json.Unmarshal(raw, &prs); err != nil {
		return nil, err
	}
	if len(prs) == 0 {
		return nil, nil
	}
	if len(prs) != 1 {
		return nil, iox.NewConflict("multiple PRs name this increment branch", "resolve the ambiguous PR association before continuing", nil)
	}
	pr := prs[0].PullRequest
	pr.description = prs[0].Body
	return &pr, nil
}
func (GitHub) Create(ctx context.Context, dir, branch, base, title, body string) (*PullRequest, error) {
	if _, err := ghInput(ctx, dir, body, "pr", "create", "--head", branch, "--base", base, "--title", title, "--body-file", "-"); err != nil {
		return nil, err
	}
	pr, err := (GitHub{}).Find(ctx, dir, branch, base)
	if err == nil && pr == nil {
		return nil, fmt.Errorf("GitHub did not return the created PR")
	}
	return pr, err
}
func (GitHub) Read(ctx context.Context, dir string, number int) (*PullRequest, error) {
	raw, err := gh(ctx, dir, "pr", "view", fmt.Sprint(number), "--json", "url,number,state,headRefOid")
	if err != nil {
		return nil, err
	}
	var pr PullRequest
	if err = json.Unmarshal(raw, &pr); err != nil {
		return nil, err
	}
	return &pr, nil
}

// EnsureComments also handles a retry after GitHub accepted a comment but the
// connection closed before gh received its response. Compare the entire part,
// allowing for line endings and whitespace trimmed by GitHub.
func (GitHub) EnsureComments(ctx context.Context, dir string, number int, comments []string) error {
	endpoint := fmt.Sprintf("repos/{owner}/{repo}/issues/%d/comments?per_page=100", number)
	raw, err := gh(ctx, dir, "api", endpoint, "--paginate")
	if err != nil {
		return err
	}
	existing := make(map[string]bool)
	// gh api --paginate emits one JSON array per page.
	pages := json.NewDecoder(bytes.NewReader(raw))
	for pages.More() {
		var page []struct{ Body string }
		if err := pages.Decode(&page); err != nil {
			return err
		}
		for _, comment := range page {
			existing[normalizedPRText(comment.Body)] = true
		}
	}
	for _, body := range comments {
		if existing[normalizedPRText(body)] {
			continue
		}
		if _, err := ghInput(ctx, dir, body, "pr", "comment", fmt.Sprint(number), "--body-file", "-"); err != nil {
			return err
		}
	}
	return nil
}
