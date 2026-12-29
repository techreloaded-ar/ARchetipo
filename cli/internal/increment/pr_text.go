package increment

import (
	"fmt"
	"strings"
	"unicode/utf16"
)

const githubBodyLimit = 65536

func normalizedPRText(text string) string {
	return strings.TrimSpace(strings.ReplaceAll(text, "\r\n", "\n"))
}

// Render the same publication on retry, even after the PR has been recorded.
// The handover URL and observations made after approval belong to the live
// dossier, not to the document we started sending to GitHub.
func pullRequestText(r Record) (title, body string, comments []string) {
	r.PR = nil
	for i, item := range r.Learning {
		if r.ApprovedAt != nil && item.CreatedAt.After(*r.ApprovedAt) {
			r.Learning = r.Learning[:i]
			break
		}
	}
	title, body = r.Title, Dossier(r)
	if r.Result != nil && r.Result.SquashCommit != nil {
		title = strings.TrimSpace(r.Result.SquashCommit.Title)
		body = strings.TrimSpace(r.Result.SquashCommit.Body) + "\n\n" + body
	}
	if bodyBreak(body, githubBodyLimit) == len(body) {
		return title, body, nil
	}

	// Keep the approval visible even when the end of the dossier is in a comment.
	header := fmt.Sprintf("**ARchetipo · %s** · Approved commit `%s`. The dossier continues in numbered comments below.\n\n", r.ID, r.ApprovedSHA)
	first := bodyBreak(body, githubBodyLimit-len(header))
	remaining := body[first:]
	body = header + body[:first]
	for len(remaining) > 0 {
		header = fmt.Sprintf("**ARchetipo · %s · Dossier continuation %d**\n\n", r.ID, len(comments)+1)
		end := bodyBreak(remaining, githubBodyLimit-len(header))
		comments = append(comments, header+remaining[:end])
		remaining = remaining[end:]
	}
	return title, body, comments
}

// Prefer a line boundary in the latter half of a part. Count supplementary
// characters as two units and never cut a UTF-8 sequence in a long line.
func bodyBreak(text string, limit int) int {
	units, line := 0, 0
	for i, r := range text {
		units += utf16.RuneLen(r)
		if units > limit {
			if line > 0 {
				return line
			}
			return i
		}
		if r == '\n' && units >= limit/2 {
			line = i + 1
		}
	}
	return len(text)
}
