package increment

import (
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

func TestPullRequestTextAtGitHubLimit(t *testing.T) {
	r := Record{ID: "inc-limit", Title: "Bookings", ApprovedSHA: "123abc", Result: &Result{SquashCommit: &SquashCommit{Title: "feat: export", Body: "Export bookings"}}}
	prefix := r.Result.SquashCommit.Body + "\n\n"
	r.Request = strings.Repeat("è", 65536-len([]rune(prefix+Dossier(r))))
	title, body, comments := pullRequestText(r)
	if title != "feat: export" || body != prefix+Dossier(r) || len(comments) != 0 {
		t.Fatal("a description at the limit should stay intact")
	}
	r.Request += "a"
	_, body, comments = pullRequestText(r)
	if len(comments) != 1 || !strings.Contains(body, r.ApprovedSHA) {
		t.Fatal("a single character over the limit must trigger a continuation and keep the approved commit visible")
	}
}

func TestPullRequestTextPreservesLongLinesAndApprovalOnRetry(t *testing.T) {
	now := time.Now().UTC()
	r := Record{
		ID: "inc-long", Title: "Bookings", ApprovedSHA: "123abc", ApprovedAt: &now,
		Request:   strings.Repeat("à🗓", 50000),
		Revisions: []Revision{{Number: 1, Proposal: Proposal{Intent: "Original"}}, {Number: 2, Proposal: Proposal{Intent: "Revised"}}},
		Result:    &Result{SquashCommit: &SquashCommit{Title: "feat: export", Body: strings.Repeat("🧪", 40000)}},
	}
	_, body, comments := pullRequestText(r)
	var joined strings.Builder
	for _, part := range append([]string{body}, comments...) {
		if !utf8.ValidString(part) || len(utf16.Encode([]rune(part))) > 65536 {
			t.Fatal("invalid or oversized part")
		}
		_, content, ok := strings.Cut(part, "\n\n")
		if !ok || content == "" {
			t.Fatal("missing continuation text")
		}
		joined.WriteString(content)
	}
	if joined.String() != r.Result.SquashCommit.Body+"\n\n"+Dossier(r) {
		t.Fatal("splitting changed the publication text")
	}
	r.PR = &PullRequest{URL: "https://example.test/pull/42"}
	r.Learning = append(r.Learning, Learning{CreatedAt: now.Add(time.Second), Observation: "Later note"})
	_, retryBody, retryComments := pullRequestText(r)
	if retryBody != body || !slices.Equal(comments, retryComments) || !strings.Contains(Dossier(r), "Later note") {
		t.Fatal("retry must preserve the approved publication and leave the live dossier intact")
	}
}
