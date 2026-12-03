// Package provider is the hangar/hangar Terraform provider: Hangar's templates, providers, tokens, shares,
// orgs and their members, webhooks and gateways as resources, and a few things to read as data sources.
package provider

import (
	"context"
	"os"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type hangarProvider struct {
	version string
}

type providerModel struct {
	URL   types.String `tfsdk:"url"`
	Token types.String `tfsdk:"token"`
}

// New answers the provider, for providerserver.
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &hangarProvider{version: version} }
}

func (p *hangarProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "hangar"
	resp.Version = p.version
}

func (p *hangarProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manage a Hangar broker: templates, providers, tokens, shares, orgs, webhooks and gateways.",
		Attributes: map[string]schema.Attribute{
			"url": schema.StringAttribute{
				Description: "The broker's URL, like https://hangar.example.com. Defaults to HANGAR_URL.",
				Optional:    true,
			},
			"token": schema.StringAttribute{
				Description: "An API token (hangar token create, or Account in the console). Defaults to HANGAR_TOKEN.",
				Optional:    true,
				Sensitive:   true,
			},
		},
	}
}

func (p *hangarProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var config providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	url, token := os.Getenv("HANGAR_URL"), os.Getenv("HANGAR_TOKEN")
	if !config.URL.IsNull() && !config.URL.IsUnknown() {
		url = config.URL.ValueString()
	}
	if !config.Token.IsNull() && !config.Token.IsUnknown() {
		token = config.Token.ValueString()
	}
	if url == "" {
		resp.Diagnostics.AddError("No broker URL", "Set url in the provider block, or HANGAR_URL.")
	}
	if token == "" {
		resp.Diagnostics.AddError("No API token", "Set token in the provider block, or HANGAR_TOKEN. Create one with hangar token create.")
	}
	if resp.Diagnostics.HasError() {
		return
	}
	c := client.New(url, token, p.version)
	resp.ResourceData = c
	resp.DataSourceData = c
}

func (p *hangarProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		newTemplateResource,
		newProviderResource,
		newTokenResource,
		newShareResource,
		newOrgResource,
		newOrgMemberResource,
		newWebhookResource,
		newGatewayResource,
	}
}

func (p *hangarProvider) DataSources(context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		newEnvironmentDataSource,
		newTemplateDataSource,
		newUserDataSource,
		newProviderProbeDataSource,
	}
}
