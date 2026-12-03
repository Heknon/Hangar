package provider

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
)

// The acceptance tests run against a real broker (sdks/terraform/acceptance.test.ts starts one, with the
// memory provider and a fake Kubernetes API, and sets these). Each resource is created, imported, changed
// behind Terraform's back (the plan must show it), put right, and deleted behind its back (the plan must
// make it again).
//
//	TF_ACC=1                    run them at all
//	HANGAR_URL, HANGAR_TOKEN    the broker, and a token of the user who applies
//	HANGAR_TEST_ENV             an environment of that user's, to share
//	HANGAR_TEST_MEMBER          another user who has signed in, to add to an org and share with
//	HANGAR_TEST_KUBE_SERVER     a Kubernetes API with namespace team-a, for hangar_provider
//	HANGAR_TEST_KUBE_TOKEN      its token
//	HANGAR_TEST_WEBHOOK_URL     somewhere webhooks may be sent

var factories = map[string]func() (tfprotov6.ProviderServer, error){
	"hangar": providerserver.NewProtocol6WithError(New("test")()),
}

func need(t *testing.T, names ...string) map[string]string {
	t.Helper()
	if os.Getenv("TF_ACC") == "" {
		t.Skip("acceptance tests run with TF_ACC=1 against a broker; see sdks/terraform/acceptance.test.ts")
	}
	values := map[string]string{}
	for _, name := range append([]string{"HANGAR_URL", "HANGAR_TOKEN"}, names...) {
		values[name] = os.Getenv(name)
		if values[name] == "" {
			t.Fatalf("%s is not set", name)
		}
	}
	return values
}

// api calls the broker as the test user, to change things behind Terraform's back.
func api(t *testing.T, op string, params []string, body any) {
	t.Helper()
	c := client.New(os.Getenv("HANGAR_URL"), os.Getenv("HANGAR_TOKEN"), "test")
	if err := c.Do(context.Background(), op, params, body, nil); err != nil {
		t.Fatalf("%s %v: %v", op, params, err)
	}
}

// suffix keeps names apart between runs against the same broker.
var suffix = fmt.Sprintf("%x", time.Now().UnixNano()%0xfffff)

// lifecycle is the steps every resource goes through: create (config), import, drift then put right (drift
// changes something through the API), and deleted behind Terraform's back (remove, when it can be made
// again), each plan checked.
func lifecycle(_ *testing.T, name, config string, check resource.TestCheckFunc, ignore []string, drift, remove func(id string)) []resource.TestStep {
	var id string
	// Each apply notes the id, which a resource made again has new.
	applied := resource.ComposeAggregateTestCheckFunc(check, resource.TestCheckResourceAttrWith(name, "id", func(value string) error { id = value; return nil }))
	steps := []resource.TestStep{
		{Config: config, Check: applied},
		{ResourceName: name, ImportState: true, ImportStateVerify: true, ImportStateVerifyIgnore: ignore},
		{PreConfig: func() { drift(id) }, Config: config, PlanOnly: true, ExpectNonEmptyPlan: true},
		{Config: config, Check: applied},
	}
	if remove == nil {
		return steps
	}
	return append(steps,
		resource.TestStep{PreConfig: func() { remove(id) }, Config: config, PlanOnly: true, ExpectNonEmptyPlan: true},
		resource.TestStep{Config: config, Check: applied},
	)
}

const header = `provider "hangar" {}
`

func regexpOf(pattern string) *regexp.Regexp { return regexp.MustCompile(pattern) }

func TestAccTemplate(t *testing.T) {
	need(t)
	name := "tf-" + suffix
	config := func(description string) string {
		return header + fmt.Sprintf(`
resource "hangar_template" "t" {
  name        = %q
  description = %q
  tags        = ["terraform", "ci"]
  source      = jsonencode({ image = "mirror.gcr.io/library/debian:bookworm-slim" })
}
`, name, description)
	}
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttr("hangar_template.t", "id", name),
		resource.TestCheckResourceAttr("hangar_template.t", "visibility", "private"),
		resource.TestCheckResourceAttr("hangar_template.t", "tags.#", "2"),
		resource.TestCheckResourceAttrWith("hangar_template.t", "ref", func(ref string) error {
			if !strings.HasSuffix(ref, "/"+name) {
				return fmt.Errorf("ref %q does not end in /%s", ref, name)
			}
			return nil
		}),
	)
	steps := lifecycle(t, "hangar_template.t", config("made by terraform"), check, nil,
		func(id string) {
			api(t, client.OpUpdateTemplate, []string{id}, map[string]any{"source": `{ "image": "mirror.gcr.io/library/debian:trixie-slim" }`, "description": "changed by hand"})
		},
		func(id string) { api(t, client.OpDeleteTemplate, []string{id}, nil) },
	)
	// And an update in place.
	steps = append(steps, resource.TestStep{Config: config("changed by terraform"), Check: resource.TestCheckResourceAttr("hangar_template.t", "description", "changed by terraform")})
	resource.Test(t, resource.TestCase{ProtoV6ProviderFactories: factories, Steps: steps})
}

func TestAccProvider(t *testing.T) {
	env := need(t, "HANGAR_TEST_KUBE_SERVER", "HANGAR_TEST_KUBE_TOKEN")
	name := "tf-" + suffix
	config := func(description string) string {
		return header + fmt.Sprintf(`
resource "hangar_provider" "p" {
  name                     = %q
  kind                     = "kubernetes"
  api_server               = %q
  namespace                = "team-a"
  token                    = %q
  insecure_skip_tls_verify = true
  description              = %q
}
`, name, env["HANGAR_TEST_KUBE_SERVER"], env["HANGAR_TEST_KUBE_TOKEN"], description)
	}
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttr("hangar_provider.p", "id", name),
		resource.TestCheckResourceAttr("hangar_provider.p", "auth_method", "token"),
		resource.TestCheckResourceAttr("hangar_provider.p", "namespace", "team-a"),
	)
	steps := lifecycle(t, "hangar_provider.p", config("lab cluster"), check, []string{"token"},
		func(id string) {
			api(t, client.OpUpdateProvider, []string{id}, map[string]any{"kind": "kubernetes", "apiServer": env["HANGAR_TEST_KUBE_SERVER"], "namespace": "team-a", "insecureSkipTlsVerify": true, "description": "changed by hand"})
		},
		func(id string) { api(t, client.OpDeleteProvider, []string{id}, nil) },
	)
	steps = append(steps, resource.TestStep{Config: config("the lab's cluster"), Check: resource.TestCheckResourceAttr("hangar_provider.p", "description", "the lab's cluster")})
	// What it can do, probed now through the broker.
	probe := config("the lab's cluster") + `
data "hangar_provider_probe" "p" {
  provider_name = hangar_provider.p.name
}
`
	steps = append(steps, resource.TestStep{Config: probe, Check: resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttrSet("data.hangar_provider_probe.p", "checked_at"),
		// The fake cluster has no storage driver: what needs one is there, unavailable, with the reason.
		resource.TestCheckResourceAttrWith("data.hangar_provider_probe.p", "unavailable.%", func(n string) error {
			if n == "0" {
				return fmt.Errorf("the probe reported nothing unavailable")
			}
			return nil
		}),
	)})
	resource.Test(t, resource.TestCase{ProtoV6ProviderFactories: factories, Steps: steps})
}

func TestAccToken(t *testing.T) {
	need(t)
	config := header + fmt.Sprintf(`
resource "hangar_token" "ci" {
  name            = "ci-%s"
  expires_in_days = 30
  scopes          = ["envs:read", "envs:create"]
  limit_template  = "ci"
}
`, suffix)
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestMatchResourceAttr("hangar_token.ci", "token", regexpOf(`^hgr_`)),
		resource.TestCheckResourceAttr("hangar_token.ci", "scopes.#", "2"),
		resource.TestCheckResourceAttr("hangar_token.ci", "limit_template", "ci"),
		resource.TestCheckResourceAttrSet("hangar_token.ci", "expires_at"),
	)
	// A token cannot be changed, only revoked: drift is a revoked one, which the plan makes again.
	revoke := func(id string) { api(t, client.OpDeleteToken, []string{id}, nil) }
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps:                    lifecycle(t, "hangar_token.ci", config, check, []string{"token", "expires_in_days"}, revoke, revoke),
	})
}

func TestAccShare(t *testing.T) {
	env := need(t, "HANGAR_TEST_ENV", "HANGAR_TEST_MEMBER")
	config := func(role string) string {
		return header + fmt.Sprintf(`
data "hangar_environment" "e" {
  id = %q
}

resource "hangar_share" "s" {
  environment = data.hangar_environment.e.env_id
  with        = %q
  role        = %q
}
`, env["HANGAR_TEST_ENV"], env["HANGAR_TEST_MEMBER"], role)
	}
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttr("hangar_share.s", "role", "viewer"),
		resource.TestCheckResourceAttr("hangar_share.s", "id", env["HANGAR_TEST_ENV"]+"/"+env["HANGAR_TEST_MEMBER"]),
		resource.TestCheckResourceAttr("data.hangar_environment.e", "state", "ready"),
	)
	steps := lifecycle(t, "hangar_share.s", config("viewer"), check, nil,
		func(string) {
			api(t, client.OpShare, []string{env["HANGAR_TEST_ENV"]}, map[string]string{"with": env["HANGAR_TEST_MEMBER"], "role": "user"})
		},
		func(string) {
			api(t, client.OpUnshare, []string{env["HANGAR_TEST_ENV"], env["HANGAR_TEST_MEMBER"]}, nil)
		},
	)
	steps = append(steps, resource.TestStep{Config: config("user"), Check: resource.TestCheckResourceAttr("hangar_share.s", "role", "user")})
	resource.Test(t, resource.TestCase{ProtoV6ProviderFactories: factories, Steps: steps})
}

func TestAccOrgAndMember(t *testing.T) {
	env := need(t, "HANGAR_TEST_MEMBER")
	slug := "tf-" + suffix
	config := func(name, role string) string {
		return header + fmt.Sprintf(`
resource "hangar_org" "o" {
  slug = %q
  name = %q
}

resource "hangar_org_member" "m" {
  org  = hangar_org.o.slug
  user = %q
  role = %q
}

data "hangar_user" "me" {
  depends_on = [hangar_org.o]
}
`, slug, name, env["HANGAR_TEST_MEMBER"], role)
	}
	orgCheck := resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttr("hangar_org.o", "id", slug),
		resource.TestCheckResourceAttr("hangar_org.o", "name", "Terraform"),
		resource.TestCheckResourceAttr("data.hangar_user.me", "orgs."+slug, "owner"),
	)
	memberCheck := resource.ComposeAggregateTestCheckFunc(
		resource.TestCheckResourceAttr("hangar_org_member.m", "id", slug+"/"+env["HANGAR_TEST_MEMBER"]),
		resource.TestCheckResourceAttr("hangar_org_member.m", "role", "member"),
	)
	org := lifecycle(t, "hangar_org.o", config("Terraform", "member"), resource.ComposeAggregateTestCheckFunc(orgCheck, memberCheck), nil,
		func(id string) {
			api(t, client.OpRenameOrg, []string{id}, map[string]string{"name": "Renamed by hand"})
		},
		nil,
	)
	member := lifecycle(t, "hangar_org_member.m", config("Terraform", "member"), memberCheck, nil,
		func(string) {
			api(t, client.OpPutOrgMember, []string{slug}, map[string]string{"user": env["HANGAR_TEST_MEMBER"], "role": "admin"})
		},
		func(string) { api(t, client.OpRemoveOrgMember, []string{slug, env["HANGAR_TEST_MEMBER"]}, nil) },
	)
	steps := append(org, member[1:]...)
	steps = append(steps, resource.TestStep{
		Config: config("Terraform Org", "admin"),
		Check: resource.ComposeAggregateTestCheckFunc(
			resource.TestCheckResourceAttr("hangar_org.o", "name", "Terraform Org"),
			resource.TestCheckResourceAttr("hangar_org_member.m", "role", "admin"),
		),
	})
	// Deleted behind Terraform's back, the org is planned again (its slug is not given out again, so this is last).
	steps = append(steps, resource.TestStep{
		PreConfig: func() { api(t, client.OpDeleteOrg, []string{slug}, nil) },
		Config:    config("Terraform Org", "admin"), PlanOnly: true, ExpectNonEmptyPlan: true,
	})
	resource.Test(t, resource.TestCase{ProtoV6ProviderFactories: factories, Steps: steps})
}

func TestAccWebhook(t *testing.T) {
	env := need(t, "HANGAR_TEST_WEBHOOK_URL")
	config := func(events string) string {
		return header + fmt.Sprintf(`
resource "hangar_webhook" "w" {
  url         = %q
  events      = %s
  description = "CI"
}
`, env["HANGAR_TEST_WEBHOOK_URL"], events)
	}
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestMatchResourceAttr("hangar_webhook.w", "id", regexpOf(`^wh-`)),
		resource.TestMatchResourceAttr("hangar_webhook.w", "secret", regexpOf(`^whsec_`)),
		resource.TestCheckResourceAttr("hangar_webhook.w", "enabled", "true"),
		resource.TestCheckResourceAttr("hangar_webhook.w", "events.#", "2"),
	)
	steps := lifecycle(t, "hangar_webhook.w", config(`["env.ready", "env.failed"]`), check, []string{"secret"},
		func(id string) {
			api(t, client.OpUpdateWebhook, []string{id}, map[string]any{"enabled": false})
		},
		func(id string) { api(t, client.OpDeleteWebhook, []string{id}, nil) },
	)
	steps = append(steps, resource.TestStep{Config: config(`["env.ready", "env.failed", "env.deleted"]`), Check: resource.TestCheckResourceAttr("hangar_webhook.w", "events.#", "3")})
	resource.Test(t, resource.TestCase{ProtoV6ProviderFactories: factories, Steps: steps})
}

func TestAccGateway(t *testing.T) {
	need(t)
	config := header + fmt.Sprintf(`
resource "hangar_gateway" "g" {
  url         = "http://gw-%s.example.test:8081"
  host_suffix = "preview-%s.example.test"
}
`, suffix, suffix)
	check := resource.ComposeAggregateTestCheckFunc(
		resource.TestMatchResourceAttr("hangar_gateway.g", "token", regexpOf(`^hgw_`)),
		resource.TestMatchResourceAttr("hangar_gateway.g", "command", regexpOf(`hangar gateway start`)),
	)
	remove := func(id string) { api(t, client.OpDeleteGateway, []string{id}, nil) }
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps:                    lifecycle(t, "hangar_gateway.g", config, check, []string{"token", "command"}, remove, remove),
	})
}

func TestAccTemplateDataSource(t *testing.T) {
	need(t)
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: header + `
data "hangar_template" "default" {
  name = "default"
}
`,
			Check: resource.ComposeAggregateTestCheckFunc(
				resource.TestCheckResourceAttrSet("data.hangar_template.default", "source"),
				resource.TestCheckResourceAttrSet("data.hangar_template.default", "scope"),
			),
		}},
	})
}
