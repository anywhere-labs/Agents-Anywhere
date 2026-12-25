package format

import "strings"

func levenshtein(a, b string) int {
	ra, rb := []rune(a), []rune(b)
	m, n := len(ra), len(rb)
	dp := make([][]int, m+1)
	for i := range dp {
		dp[i] = make([]int, n+1)
		dp[i][0] = i
	}
	for j := 0; j <= n; j++ {
		dp[0][j] = j
	}
	for i := 1; i <= m; i++ {
		for j := 1; j <= n; j++ {
			cost := 1
			if ra[i-1] == rb[j-1] {
				cost = 0
			}
			v := dp[i-1][j] + 1
			if dp[i][j-1]+1 < v {
				v = dp[i][j-1] + 1
			}
			if dp[i-1][j-1]+cost < v {
				v = dp[i-1][j-1] + cost
			}
			dp[i][j] = v
		}
	}
	return dp[m][n]
}

// SuggestCommand returns the closest candidate command or flag name, if within edit-distance threshold.
func SuggestCommand(input string, candidates []string) string {
	target := strings.ToLower(input)
	best := ""
	bestDist := 1 << 30
	for _, cand := range candidates {
		c := strings.ToLower(cand)
		if len(target) >= 2 && strings.HasPrefix(c, target) {
			return cand
		}
		dist := levenshtein(target, c)
		maxDist := len(c) / 2
		if maxDist < 2 {
			maxDist = 2
		}
		if dist <= maxDist && dist < bestDist {
			bestDist = dist
			best = cand
		}
	}
	return best
}
