package provider

import (
	"context"
	"encoding/json"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// ---- data.hangar_environment -----------------------------------------------------------------------------

type environmentDataSource struct{ configuredSource }

type environmentData struct {
	ID       types.String `tfsdk:"id"`
	EnvID    types.String `tfsdk:"env_id"`
	Name     types.String `tfsdk:"name"`
	Owner    types.String `tfsdk:"owner"`
	State    types.String `tfsdk:"state"`
	Provider types.String `tfsdk:"provider_name"`
	Template types.String `tfsdk:"template"`
	Labels   types.Map    `tfsdk:"labels"`
}

func newEnvironmentDataSource() datasource.DataSource { return &environmentDataSource{} }

func (d *environmentDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_environment"
}

func (d *environmentDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "An environment you can see, by id or name. Environments themselves are made with hangar new or the SDKs, not Terraform.",
		Attributes: map[string]schema.Attribute{
			"id":            schema.StringAttribute{Required: true, Description: "The environment's id (env-...) or name."},
			"env_id":        schema.StringAttribute{Computed: true},
			"name":          schema.StringAttribute{Computed: true},
			"owner":         schema.StringAttribute{Computed: true},
			"state":         schema.StringAttribute{Computed: true, Description: "creating, ready, paused, failed, ..."},
			"provider_name": schema.StringAttribute{Computed: true},
			"template":      schema.StringAttribute{Computed: true},
			"labels":        schema.MapAttribute{ElementType: types.StringType, Computed: true},
		},
	}
}

func (d *environmentDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var data environmentData
	resp.Diagnostics.Append(req.Config.Get(ctx, &data)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var env client.Environment
	if err := d.client.Do(ctx, client.OpGetEnvironment, []string{data.ID.ValueString()}, nil, &env); err != nil {
		failed(&resp.Diagnostics, "read the environment", err)
		return
	}
	data.EnvID = types.StringValue(env.EnvID)
	data.Name = types.StringValue(env.Name)
	data.Owner = types.StringValue(env.Owner)
	data.State = types.StringValue(env.State)
	data.Provider = types.StringValue(env.Provider)
	data.Template = stringOrNull(env.Template)
	labels := env.Labels
	if labels == nil {
		labels = map[string]string{}
	}
	value, diags := types.MapValueFrom(ctx, types.StringType, labels)
	resp.Diagnostics.Append(diags...)
	data.Labels = value
	resp.Diagnostics.Append(resp.State.Set(ctx, data)...)
}

// ---- data.hangar_template --------------------------------------------------------------------------------

type templateDataSource struct{ configuredSource }

type templateData struct {
	Name        types.String `tfsdk:"name"`
	Source      types.String `tfsdk:"source"`
	Description types.String `tfsdk:"description"`
	Ref         types.String `tfsdk:"ref"`
	Scope       types.String `tfsdk:"scope"`
	Tags        types.Set    `tfsdk:"tags"`
}

func newTemplateDataSource() datasource.DataSource { return &templateDataSource{} }

func (d *templateDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_template"
}

func (d *templateDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "A template you can use: yours, your orgs', or one the broker ships.",
		Attributes: map[string]schema.Attribute{
			"name":        schema.StringAttribute{Required: true},
			"source":      schema.StringAttribute{Computed: true, Description: "Its YAML."},
			"description": schema.StringAttribute{Computed: true},
			"ref":         schema.StringAttribute{Computed: true},
			"scope":       schema.StringAttribute{Computed: true, Description: "Whose it is: builtin, user, org, ..."},
			"tags":        schema.SetAttribute{ElementType: types.StringType, Computed: true},
		},
	}
}

func (d *templateDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var data templateData
	resp.Diagnostics.Append(req.Config.Get(ctx, &data)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var view client.TemplateView
	if err := d.client.Do(ctx, client.OpGetTemplate, []string{data.Name.ValueString()}, nil, &view); err != nil {
		failed(&resp.Diagnostics, "read the template", err)
		return
	}
	data.Source = types.StringValue(view.Source)
	data.Description = stringOrNull(view.Description)
	data.Ref = types.StringValue(view.Ref)
	data.Scope = types.StringValue(view.Scope)
	data.Tags = setOf(ctx, view.Tags, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, data)...)
}

// ---- data.hangar_user ------------------------------------------------------------------------------------

type userDataSource struct{ configuredSource }

type userData struct {
	ID     types.String `tfsdk:"id"`
	Name   types.String `tfsdk:"name"`
	Email  types.String `tfsdk:"email"`
	Admin  types.Bool   `tfsdk:"admin"`
	Orgs   types.Map    `tfsdk:"orgs"`
	Scopes types.Set    `tfsdk:"scopes"`
}

func newUserDataSource() datasource.DataSource { return &userDataSource{} }

func (d *userDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_user"
}

func (d *userDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Who the provider's token belongs to.",
		Attributes: map[string]schema.Attribute{
			"id":     schema.StringAttribute{Computed: true},
			"name":   schema.StringAttribute{Computed: true},
			"email":  schema.StringAttribute{Computed: true},
			"admin":  schema.BoolAttribute{Computed: true},
			"orgs":   schema.MapAttribute{ElementType: types.StringType, Computed: true, Description: "Their orgs, slug to role."},
			"scopes": schema.SetAttribute{ElementType: types.StringType, Computed: true, Description: "What the token may do."},
		},
	}
}

func (d *userDataSource) Read(ctx context.Context, _ datasource.ReadRequest, resp *datasource.ReadResponse) {
	var me client.Me
	if err := d.client.Do(ctx, client.OpMe, nil, nil, &me); err != nil {
		failed(&resp.Diagnostics, "read who you are", err)
		return
	}
	orgs := map[string]string{}
	for _, org := range me.Orgs {
		orgs[org.Slug] = org.Role
	}
	orgMap, diags := types.MapValueFrom(ctx, types.StringType, orgs)
	resp.Diagnostics.Append(diags...)
	data := userData{
		ID: types.StringValue(me.ID), Name: stringOrNull(me.Name), Email: stringOrNull(me.Email), Admin: types.BoolValue(me.Admin),
		Orgs: orgMap, Scopes: setOf(ctx, me.Scopes, &resp.Diagnostics),
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, data)...)
}

// ---- data.hangar_provider_probe --------------------------------------------------------------------------

type providerProbeDataSource struct{ configuredSource }

type providerProbeData struct {
	Provider    types.String `tfsdk:"provider_name"`
	CheckedAt   types.String `tfsdk:"checked_at"`
	Available   types.Set    `tfsdk:"available"`
	Unavailable types.Map    `tfsdk:"unavailable"`
}

func newProviderProbeDataSource() datasource.DataSource { return &providerProbeDataSource{} }

func (d *providerProbeDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_provider_probe"
}

func (d *providerProbeDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "What a provider can do, found by probing it now: forks that copy disks, disk snapshots, and the rest.",
		Attributes: map[string]schema.Attribute{
			"provider_name": schema.StringAttribute{Required: true},
			"checked_at":    schema.StringAttribute{Computed: true},
			"available":     schema.SetAttribute{ElementType: types.StringType, Computed: true, Description: "The capabilities it has, like fork.volume-clone."},
			"unavailable":   schema.MapAttribute{ElementType: types.StringType, Computed: true, Description: "Each capability it lacks, with why."},
		},
	}
}

func (d *providerProbeDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	var data providerProbeData
	resp.Diagnostics.Append(req.Config.Get(ctx, &data)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var answer client.ProbeAnswer
	if err := d.client.Do(ctx, client.OpProbeProvider, []string{data.Provider.ValueString()}, map[string]string{}, &answer); err != nil {
		failed(&resp.Diagnostics, "probe the provider", err)
		return
	}
	var probe *client.ProbeResult
	if err := json.Unmarshal(answer.Probe, &probe); err != nil || probe == nil {
		resp.Diagnostics.AddError("No probe", data.Provider.ValueString()+" cannot be probed: its provider does not report what it can do.")
		return
	}
	available, unavailable := []string{}, map[string]string{}
	for name, check := range probe.Results {
		if check.Available {
			available = append(available, name)
			continue
		}
		var reason string
		if json.Unmarshal(check.Reason, &reason) != nil {
			reason = string(check.Reason)
		}
		unavailable[name] = reason
	}
	data.CheckedAt = types.StringValue(probe.CheckedAt)
	data.Available = setOf(ctx, available, &resp.Diagnostics)
	value, diags := types.MapValueFrom(ctx, types.StringType, unavailable)
	resp.Diagnostics.Append(diags...)
	data.Unavailable = value
	resp.Diagnostics.Append(resp.State.Set(ctx, data)...)
}
