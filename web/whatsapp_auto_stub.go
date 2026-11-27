//go:build !windows

package web

import "net/http"

func waAutoUnavailable(w http.ResponseWriter) {
	http.Error(w, "WhatsApp Desktop auto-sender is only available on Windows", http.StatusNotImplemented)
}

func (s *Server) whatsappAutoStart(w http.ResponseWriter, r *http.Request)     { waAutoUnavailable(w) }
func (s *Server) whatsappAutoStatus(w http.ResponseWriter, r *http.Request)    { waAutoUnavailable(w) }
func (s *Server) whatsappAutoPause(w http.ResponseWriter, r *http.Request)     { waAutoUnavailable(w) }
func (s *Server) whatsappAutoResume(w http.ResponseWriter, r *http.Request)    { waAutoUnavailable(w) }
func (s *Server) whatsappAutoStop(w http.ResponseWriter, r *http.Request)      { waAutoUnavailable(w) }
func (s *Server) whatsappAutoCampaigns(w http.ResponseWriter, r *http.Request) { waAutoUnavailable(w) }

// desktopSentPhones: the desktop sender only exists on Windows.
func desktopSentPhones() []string { return nil }

func (s *Server) whatsappAutoResumeCampaign(w http.ResponseWriter, r *http.Request) {
	waAutoUnavailable(w)
}

// whatsappAutoContactedPhones returns an empty set so the UI keeps working.
func (s *Server) whatsappAutoContactedPhones(w http.ResponseWriter, r *http.Request) {
	renderJSON(w, http.StatusOK, map[string]any{"phones": []string{}, "count": 0})
}

func (s *Server) whatsappAutoDeleteCampaign(w http.ResponseWriter, r *http.Request) {
	waAutoUnavailable(w)
}
