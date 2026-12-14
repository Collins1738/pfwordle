# pfwordle

## Public weekly top three

`GET /api/leaderboard/weekly/top3` returns the current Monday–Friday leaderboard in America/New_York, with at most three ranked players. No authentication or query parameters are required. Scores follow the same ranking and NFL holiday exclusions as `/api/leaderboard/weekly`.

```json
{
  "weekStart": "2026-12-14",
  "weekEnd": "2026-12-18",
  "asOf": "2026-12-14",
  "leaders": [
    { "rank": 1, "name": "Example Player", "totalScore": 1800, "wins": 2, "played": 2 }
  ]
}
```

`leaders` is an empty array when nobody has finished a game this week.
