package web

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// Bridge reverse proxies
//
// The browser talks to the WhatsApp / email bridges through the scraper's own
// origin (/wa-bridge/*, /email-bridge/*). That way a VPS deployment only has
// to expose port 8080 (or the nginx domain) and the bridge ports stay closed.
// ---------------------------------------------------------------------------

const (
	defaultWABridgeURL    = "http://localhost:3001"
	defaultEmailBridgeURL = "http://localhost:3002"
	// bridgeLookupTimeout bounds calls the backend makes to a bridge itself.
	bridgeLookupTimeout = 4 * time.Second
)

func waBridgeURL() string {
	if v := strings.TrimRight(os.Getenv("WA_BRIDGE_URL"), "/"); v != "" {
		return v
	}
	return defaultWABridgeURL
}

func emailBridgeURL() string {
	if v := strings.TrimRight(os.Getenv("EMAIL_BRIDGE_URL"), "/"); v != "" {
		return v
	}
	return defaultEmailBridgeURL
}

// newBridgeProxy returns a handler forwarding /<prefix>/x to <target>/x.
func newBridgeProxy(prefix, target string) http.Handler {
	u, err := url.Parse(target)
	if err != nil {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "invalid bridge url", http.StatusBadGateway)
		})
	}
	proxy := httputil.NewSingleHostReverseProxy(u)
	proxy.ErrorHandler = func(w http.ResponseWriter, _ *http.Request, err error) {
		renderJSON(w, http.StatusBadGateway, apiError{Code: http.StatusBadGateway, Message: "bridge unreachable: " + err.Error()})
	}
	return http.StripPrefix(prefix, proxy)
}

// ---------------------------------------------------------------------------
// Per-job outreach stats (used by the searchable job pickers)
// ---------------------------------------------------------------------------

type jobContacts struct {
	modTime time.Time
	phones  []string // normalized, mobile only
	emails  []string // lower-cased
}

var (
	jobContactsCache   = map[string]jobContacts{}
	jobContactsCacheMu sync.Mutex
	emailSplitRe       = regexp.MustCompile(`[,;\s]+`)
	simpleEmailRe      = regexp.MustCompile(`^[^\s@%]+@[^\s@]+\.[a-zA-Z]{2,}$`)
	imageExtRe         = regexp.MustCompile(`(?i)\.(png|jpe?g|gif|svg|webp|bmp|ico)$`)
)

// normalizeOutreachPhone mirrors cleanPhone() in wa-bridge so phone sets from
// every source compare equal.
func normalizeOutreachPhone(raw string) string {
	s := strings.NewReplacer(" ", "", "-", "", "(", "", ")", "", "+", "").Replace(strings.TrimSpace(raw))
	if len(s) == 10 && s[0] == '0' && (s[1] == '5' || s[1] == '6' || s[1] == '7') {
		s = "212" + s[1:]
	}
	return s
}

// isLandline reports Moroccan fax/landline numbers (not on WhatsApp).
func isLandline(normalized string) bool {
	return strings.HasPrefix(normalized, "2125")
}

func (s *Server) loadJobContacts(ctx context.Context, jobID string) (jobContacts, bool) {
	path, err := s.svc.GetCSV(ctx, jobID)
	if err != nil {
		return jobContacts{}, false
	}
	st, err := os.Stat(path)
	if err != nil {
		return jobContacts{}, false
	}

	jobContactsCacheMu.Lock()
	cached, ok := jobContactsCache[jobID]
	jobContactsCacheMu.Unlock()
	if ok && cached.modTime.Equal(st.ModTime()) {
		return cached, true
	}

	f, err := os.Open(path)
	if err != nil {
		return jobContacts{}, false
	}
	defer f.Close()

	r := csv.NewReader(f)
	r.FieldsPerRecord = -1
	header, err := r.Read()
	if err != nil {
		return jobContacts{}, false
	}
	phoneIdx, emailIdx := -1, -1
	for i, h := range header {
		switch strings.ToLower(strings.TrimSpace(h)) {
		case "phone":
			phoneIdx = i
		case "emails", "email":
			emailIdx = i
		}
	}

	out := jobContacts{modTime: st.ModTime()}
	seenP, seenE := map[string]bool{}, map[string]bool{}
	for {
		row, err := r.Read()
		if err == io.EOF {
			break
		}
		if err != nil {
			continue
		}
		if phoneIdx >= 0 && phoneIdx < len(row) {
			p := normalizeOutreachPhone(row[phoneIdx])
			if p != "" && !isLandline(p) && !seenP[p] {
				seenP[p] = true
				out.phones = append(out.phones, p)
			}
		}
		if emailIdx >= 0 && emailIdx < len(row) {
			for _, e := range emailSplitRe.Split(row[emailIdx], -1) {
				e = strings.ToLower(strings.TrimSpace(e))
				if e == "" || !simpleEmailRe.MatchString(e) || imageExtRe.MatchString(e) || seenE[e] {
					continue
				}
				seenE[e] = true
				out.emails = append(out.emails, e)
			}
		}
	}

	jobContactsCacheMu.Lock()
	jobContactsCache[jobID] = out
	jobContactsCacheMu.Unlock()
	return out, true
}

// fetchBridgeList GETs url and decodes {key: [...string]}; errors yield nil.
func fetchBridgeList(target, key string) []string {
	client := &http.Client{Timeout: bridgeLookupTimeout}
	resp, err := client.Get(target)
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil
	}
	var body map[string][]string
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil
	}
	return body[key]
}

type jobOutreachStat struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Date       string `json:"date"`
	Status     string `json:"status"`
	Phones     int    `json:"phones"`
	WASent     int    `json:"wa_sent"`
	WALeft     int    `json:"wa_left"`
	Emails     int    `json:"emails"`
	EmailSent  int    `json:"email_sent"`
	EmailLeft  int    `json:"email_left"`
	Started    bool   `json:"started"`  // at least one contact reached
	Finished   bool   `json:"finished"` // nothing left to send
	TotalLeft  int    `json:"total_left"`
	TotalReach int    `json:"total_reach"`
}

// apiJobsOutreach returns completed jobs with how many of their leads were
// already messaged (WhatsApp) / emailed, never-contacted jobs first.
func (s *Server) apiJobsOutreach(w http.ResponseWriter, r *http.Request) {
	jobs, err := s.svc.All(r.Context())
	if err != nil {
		renderJSON(w, http.StatusInternalServerError, apiError{Code: 500, Message: err.Error()})
		return
	}

	var wg sync.WaitGroup
	var bridgePhones, bridgeEmails []string
	wg.Add(2)
	go func() { defer wg.Done(); bridgePhones = fetchBridgeList(waBridgeURL()+"/sent-phones", "phones") }()
	go func() { defer wg.Done(); bridgeEmails = fetchBridgeList(emailBridgeURL()+"/sent-emails", "emails") }()
	wg.Wait()

	sentPhones := map[string]bool{}
	for _, p := range append(bridgePhones, desktopSentPhones()...) {
		sentPhones[normalizeOutreachPhone(p)] = true
	}
	sentEmails := map[string]bool{}
	for _, e := range bridgeEmails {
		sentEmails[strings.ToLower(strings.TrimSpace(e))] = true
	}

	out := make([]jobOutreachStat, 0, len(jobs))
	for _, j := range jobs {
		if j.Status != StatusOK {
			continue
		}
		st := jobOutreachStat{ID: j.ID, Name: j.Name, Date: j.Date.Format(time.RFC3339), Status: j.Status}
		if c, ok := s.loadJobContacts(r.Context(), j.ID); ok {
			st.Phones = len(c.phones)
			for _, p := range c.phones {
				if sentPhones[p] {
					st.WASent++
				}
			}
			st.Emails = len(c.emails)
			for _, e := range c.emails {
				if sentEmails[e] {
					st.EmailSent++
				}
			}
		}
		st.WALeft = st.Phones - st.WASent
		st.EmailLeft = st.Emails - st.EmailSent
		st.TotalLeft = st.WALeft + st.EmailLeft
		st.TotalReach = st.WASent + st.EmailSent
		st.Started = st.TotalReach > 0
		st.Finished = st.TotalLeft == 0 && (st.Phones+st.Emails) > 0
		out = append(out, st)
	}

	// Not-yet-contacted first, then partially sent, then finished; newest first within a group.
	rank := func(x jobOutreachStat) int {
		switch {
		case x.Phones+x.Emails == 0:
			return 3 // nothing to contact: keep at the bottom
		case !x.Started:
			return 0
		case !x.Finished:
			return 1
		default:
			return 2
		}
	}
	sort.SliceStable(out, func(a, b int) bool {
		ra, rb := rank(out[a]), rank(out[b])
		if ra != rb {
			return ra < rb
		}
		return out[a].Date > out[b].Date
	})

	renderJSON(w, http.StatusOK, out)
}
