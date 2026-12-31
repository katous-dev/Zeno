package storage

import "regexp"

var prefixPattern = regexp.MustCompile("^u[0-9a-f]{8}-$")
var bucketPattern = regexp.MustCompile("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$")

type Statement struct {
	Effect           string
	Action, Resource []string
}
type Policy struct {
	Version   string
	Statement []Statement
}

func Tenant(prefix string, suspended bool) (Policy, error) {
	p, err := Scope(prefix, "", "read_write")
	if err != nil {
		return Policy{}, err
	}
	if suspended {
		p.Statement = []Statement{{"Deny", []string{"s3:*"}, []string{"arn:aws:s3:::" + prefix + "*", "arn:aws:s3:::" + prefix + "*/*"}}}
	}
	return p, nil
}
