package provider

import (
	"context"
	"fmt"
	"strings"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// configured is what every resource and data source embeds: the client the provider made.
type configured struct {
	client *client.Client
}

func (c *configured) set(data any, diags *diag.Diagnostics) {
	if data == nil {
		return
	}
	got, ok := data.(*client.Client)
	if !ok {
		diags.AddError("Unexpected provider data", fmt.Sprintf("expected *client.Client, got %T", data))
		return
	}
	c.client = got
}

func (c *configured) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	c.set(req.ProviderData, &resp.Diagnostics)
}

type configuredSource struct{ configured }

func (c *configuredSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	c.set(req.ProviderData, &resp.Diagnostics)
}

// failed adds the broker's refusal (or the network error) as an error diagnostic.
func failed(diags *diag.Diagnostics, what string, err error) {
	diags.AddError("Could not "+what, err.Error())
}

// stringOrNull is a *string from the API as a Terraform string: null when absent.
func stringOrNull(value *string) types.String {
	if value == nil {
		return types.StringNull()
	}
	return types.StringValue(*value)
}

// notEmpty is on every optional string: leave it out rather than set it to "". The API keeps no empty values, so
// "" would read back as null and Terraform would report the provider changed what was planned.
var notEmpty = []validator.String{stringvalidator.LengthAtLeast(1)}

// optional is a Terraform string as an optional API field: nil when null, unknown or empty.
func optional(value types.String) *string {
	if value.IsNull() || value.IsUnknown() || value.ValueString() == "" {
		return nil
	}
	v := value.ValueString()
	return &v
}

// stringsOf reads a set or list of strings (nil when null or unknown).
func stringsOf(ctx context.Context, value interface {
	IsNull() bool
	IsUnknown() bool
	ElementsAs(context.Context, any, bool) diag.Diagnostics
}, diags *diag.Diagnostics) []string {
	if value.IsNull() || value.IsUnknown() {
		return nil
	}
	var out []string
	diags.Append(value.ElementsAs(ctx, &out, false)...)
	return out
}

func setOf(ctx context.Context, values []string, diags *diag.Diagnostics) types.Set {
	if values == nil {
		values = []string{}
	}
	set, d := types.SetValueFrom(ctx, types.StringType, values)
	diags.Append(d...)
	return set
}

// twoPart splits an import ID like "org/user" into its parts; format says what it looks like.
// importID takes the import ID as the resource's id, refusing an empty one: given none, the framework leaves the
// imported state null, and Read failed converting it ("Value Conversion Error") instead of saying what to give.
func importID(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) bool {
	if strings.TrimSpace(req.ID) == "" {
		resp.Diagnostics.AddError("Missing import ID", "Give the ID of what to import, as in: terraform import <address> <id>.")
		return false
	}
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
	return !resp.Diagnostics.HasError()
}

func twoPart(id, format string, diags *diag.Diagnostics) (string, string, bool) {
	first, second, ok := strings.Cut(id, "/")
	if !ok || first == "" || second == "" || strings.Contains(second, "/") {
		diags.AddError("Unexpected import ID", fmt.Sprintf("Import it as %s, got %q.", format, id))
		return "", "", false
	}
	return first, second, true
}
