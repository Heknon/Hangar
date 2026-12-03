package provider

import (
	"context"
	"encoding/json"

	"github.com/hangar/terraform-provider-hangar/internal/client"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

// providerResource is hangar_provider: a Kubernetes or OpenShift namespace of the user's, where their
// environments can run.
type providerResource struct{ configured }

type clusterModel struct {
	ID                    types.String `tfsdk:"id"`
	Name                  types.String `tfsdk:"name"`
	Kind                  types.String `tfsdk:"kind"`
	APIServer             types.String `tfsdk:"api_server"`
	Namespace             types.String `tfsdk:"namespace"`
	CACertificate         types.String `tfsdk:"ca_certificate"`
	InsecureSkipTLSVerify types.Bool   `tfsdk:"insecure_skip_tls_verify"`
	Description           types.String `tfsdk:"description"`
	BundleImage           types.String `tfsdk:"bundle_image"`
	StorageClass          types.String `tfsdk:"storage_class"`
	RuntimeClassName      types.String `tfsdk:"runtime_class_name"`
	Gateway               types.String `tfsdk:"gateway"`
	ImagePullSecrets      types.List   `tfsdk:"image_pull_secrets"`
	Token                 types.String `tfsdk:"token"`
	Kubeconfig            types.String `tfsdk:"kubeconfig"`
	KubeconfigContext     types.String `tfsdk:"kubeconfig_context"`
	ClientCertificate     types.String `tfsdk:"client_certificate"`
	ClientKey             types.String `tfsdk:"client_key"`
	TokenWO               types.String `tfsdk:"token_wo"`
	KubeconfigWO          types.String `tfsdk:"kubeconfig_wo"`
	ClientCertificateWO   types.String `tfsdk:"client_certificate_wo"`
	ClientKeyWO           types.String `tfsdk:"client_key_wo"`
	CredentialsWOVersion  types.Int64  `tfsdk:"credentials_wo_version"`
	AuthMethod            types.String `tfsdk:"auth_method"`
}

// credentialPaths are the ways to give a provider's credential: exactly one is set.
var credentialPaths = []path.Expression{
	path.MatchRoot("token"), path.MatchRoot("kubeconfig"), path.MatchRoot("client_certificate"),
	path.MatchRoot("token_wo"), path.MatchRoot("kubeconfig_wo"), path.MatchRoot("client_certificate_wo"),
}

func newProviderResource() resource.Resource { return &providerResource{} }

func (r *providerResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_provider"
}

func (r *providerResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	// The credential: write-only (Terraform 1.11 and later: never in the plan or state, so an import plans no
	// change; change credentials_wo_version to send a new one), or sensitive (any Terraform: kept in the state,
	// and since Hangar never returns it, an imported provider plans an update that sends it).
	credential := func(description string) schema.StringAttribute {
		return schema.StringAttribute{
			Optional: true, Sensitive: true, Description: description + " Kept in the state; Hangar never returns it, so an import plans an update that sends it. Prefer the _wo form on Terraform 1.11 and later.",
			Validators: []validator.String{stringvalidator.LengthAtLeast(1), stringvalidator.ExactlyOneOf(credentialPaths...)},
		}
	}
	writeOnly := func(description string) schema.StringAttribute {
		return schema.StringAttribute{
			Optional: true, Sensitive: true, WriteOnly: true, Description: description + " Write-only (Terraform 1.11 and later): sent when the provider is made, and again when credentials_wo_version changes.",
			Validators: []validator.String{stringvalidator.LengthAtLeast(1), stringvalidator.ExactlyOneOf(credentialPaths...)},
		}
	}
	plain := func(description string) schema.StringAttribute {
		return schema.StringAttribute{Optional: true, Description: description, Validators: notEmpty}
	}
	resp.Schema = schema.Schema{
		Description: "A Kubernetes or OpenShift namespace of yours where your environments can run (the broker must allow user providers). Import it by name.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, Description: "The provider's name.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name": schema.StringAttribute{Required: true, Description: "Its name; changing it makes a new provider.", PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}},
			"kind": schema.StringAttribute{
				Required: true, Description: "kubernetes or openshift.",
				Validators: []validator.String{stringvalidator.OneOf("kubernetes", "openshift")},
			},
			"api_server":               plain("The cluster's API server URL. Not needed with a kubeconfig."),
			"namespace":                schema.StringAttribute{Required: true, Description: "The namespace environments run in."},
			"ca_certificate":           plain("PEM of the CA that signed the API server's certificate."),
			"insecure_skip_tls_verify": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false), Description: "Skip checking the API server's certificate, where the broker allows it."},
			"description":              plain("A note for whoever reads the list."),
			"bundle_image":             plain("The bundle image, when it is not the broker's."),
			"storage_class":            plain("The storage class for environments' disks."),
			"runtime_class_name":       plain("The runtime class environments' pods use."),
			"gateway":                  plain("A gateway of yours (hangar_gateway) that previews go through."),
			"image_pull_secrets":       schema.ListAttribute{ElementType: types.StringType, Optional: true, Computed: true, Description: "Secrets in the namespace for pulling images."},
			"token":                    credential("A service account token."),
			"kubeconfig":               credential("A kubeconfig."),
			"kubeconfig_context":       plain("The kubeconfig context to use."),
			"client_certificate":       credential("A client certificate (PEM), with client_key."),
			"client_key":               schema.StringAttribute{Optional: true, Sensitive: true, Description: "The client certificate's key (PEM).", Validators: notEmpty},
			"token_wo":                 writeOnly("A service account token."),
			"kubeconfig_wo":            writeOnly("A kubeconfig."),
			"client_certificate_wo":    writeOnly("A client certificate (PEM), with client_key_wo."),
			"client_key_wo":            schema.StringAttribute{Optional: true, Sensitive: true, WriteOnly: true, Description: "The client certificate's key (PEM), write-only.", Validators: notEmpty},
			"credentials_wo_version":   schema.Int64Attribute{Optional: true, Description: "Change it (1, 2, ...) to send the write-only credential again, after you change it."},
			"auth_method":              schema.StringAttribute{Computed: true, Description: "token, kubeconfig or clientCertificate.", PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

// kubernetesProvider is the body of POST /v1/providers and PUT /v1/providers/{name} for the kubernetes and openshift
// kinds. The API's ProviderInput takes any kind's settings as top-level fields (kinds are data, GET
// /v1/provider-kinds), so its generated type has none of them: these are the Kubernetes kinds' own (the protocol's
// KubernetesProviderInput).
type kubernetesProvider struct {
	Name                  string          `json:"name,omitempty"`
	Kind                  string          `json:"kind"`
	Auth                  json.RawMessage `json:"auth,omitempty"`
	ApiServer             *string         `json:"apiServer,omitempty"`
	Namespace             string          `json:"namespace"`
	CaCertificate         *string         `json:"caCertificate,omitempty"`
	InsecureSkipTlsVerify *bool           `json:"insecureSkipTlsVerify,omitempty"`
	Description           *string         `json:"description,omitempty"`
	BundleImage           *string         `json:"bundleImage,omitempty"`
	StorageClass          *string         `json:"storageClass,omitempty"`
	RuntimeClassName      *string         `json:"runtimeClassName,omitempty"`
	Gateway               *string         `json:"gateway,omitempty"`
	ImagePullSecrets      []string        `json:"imagePullSecrets,omitempty"`
}

// kubernetesView is a Kubernetes kind's provider as the API answers it: the fields every provider has, and the
// settings its kind's form names that the generated ProviderView does not.
type kubernetesView struct {
	client.ProviderView
	CaCertificate    *string `json:"caCertificate,omitempty"`
	BundleImage      *string `json:"bundleImage,omitempty"`
	StorageClass     *string `json:"storageClass,omitempty"`
	RuntimeClassName *string `json:"runtimeClassName,omitempty"`
}

// auth is the credential in the model, as the API takes it; nil when none is set (an import). Write-only values
// are only in the configuration, so `m` is the configuration where those count.
func (m *clusterModel) auth() json.RawMessage {
	var value map[string]string
	set := func(s types.String) bool { return !s.IsNull() && !s.IsUnknown() }
	switch {
	case set(m.Token):
		value = map[string]string{"method": "token", "token": m.Token.ValueString()}
	case set(m.TokenWO):
		value = map[string]string{"method": "token", "token": m.TokenWO.ValueString()}
	case set(m.Kubeconfig), set(m.KubeconfigWO):
		kubeconfig := m.Kubeconfig
		if !set(kubeconfig) {
			kubeconfig = m.KubeconfigWO
		}
		value = map[string]string{"method": "kubeconfig", "kubeconfig": kubeconfig.ValueString()}
		if context := optional(m.KubeconfigContext); context != nil {
			value["context"] = *context
		}
	case set(m.ClientCertificate):
		value = map[string]string{"method": "clientCertificate", "certificate": m.ClientCertificate.ValueString(), "key": m.ClientKey.ValueString()}
	case set(m.ClientCertificateWO):
		value = map[string]string{"method": "clientCertificate", "certificate": m.ClientCertificateWO.ValueString(), "key": m.ClientKeyWO.ValueString()}
	default:
		return nil
	}
	encoded, _ := json.Marshal(value)
	return encoded
}

func (m *clusterModel) update(ctx context.Context, diags *diag.Diagnostics) kubernetesProvider {
	insecure := m.InsecureSkipTLSVerify.ValueBool()
	return kubernetesProvider{
		Kind:                  m.Kind.ValueString(),
		ApiServer:             optional(m.APIServer),
		Namespace:             m.Namespace.ValueString(),
		CaCertificate:         optional(m.CACertificate),
		InsecureSkipTlsVerify: &insecure,
		Description:           optional(m.Description),
		BundleImage:           optional(m.BundleImage),
		StorageClass:          optional(m.StorageClass),
		RuntimeClassName:      optional(m.RuntimeClassName),
		Gateway:               optional(m.Gateway),
		ImagePullSecrets:      stringsOf(ctx, m.ImagePullSecrets, diags),
	}
}

func (m *clusterModel) read(ctx context.Context, view kubernetesView, diags *diag.Diagnostics) {
	m.ID = types.StringValue(view.Name)
	m.Name = types.StringValue(view.Name)
	var kind string
	if json.Unmarshal(view.Kind, &kind) == nil {
		m.Kind = types.StringValue(kind)
	}
	m.APIServer = stringOrNull(view.ApiServer)
	m.Namespace = stringOrNull(view.Namespace)
	m.CACertificate = stringOrNull(view.CaCertificate)
	m.InsecureSkipTLSVerify = types.BoolValue(view.InsecureSkipTlsVerify != nil && *view.InsecureSkipTlsVerify)
	m.Description = stringOrNull(view.Description)
	m.BundleImage = stringOrNull(view.BundleImage)
	m.StorageClass = stringOrNull(view.StorageClass)
	m.RuntimeClassName = stringOrNull(view.RuntimeClassName)
	m.Gateway = stringOrNull(view.Gateway)
	secrets := view.ImagePullSecrets
	if secrets == nil {
		secrets = []string{}
	}
	list, d := types.ListValueFrom(ctx, types.StringType, secrets)
	diags.Append(d...)
	m.ImagePullSecrets = list
	m.AuthMethod = stringOrNull(view.AuthMethod)
}

func (r *providerResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan, config clusterModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	update := plan.update(ctx, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	input := update
	input.Name = plan.Name.ValueString()
	input.Auth = config.auth()
	var view kubernetesView
	if err := r.client.Do(ctx, client.OpCreateProvider, nil, input, &view); err != nil {
		failed(&resp.Diagnostics, "add the provider", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *providerResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state clusterModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	var view kubernetesView
	if err := r.client.Do(ctx, client.OpGetProvider, []string{state.ID.ValueString()}, nil, &view); err != nil {
		if client.IsNotFound(err) {
			resp.State.RemoveResource(ctx)
			return
		}
		failed(&resp.Diagnostics, "read the provider", err)
		return
	}
	if view.Scope != "user" {
		resp.Diagnostics.AddError("Not your provider", view.Name+" is shared by the broker's operator; only providers you added can be managed here.")
		return
	}
	state.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, state)...)
}

func (r *providerResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state, config clusterModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	update := plan.update(ctx, &resp.Diagnostics)
	if update.ImagePullSecrets == nil {
		update.ImagePullSecrets = []string{}
	}
	if resp.Diagnostics.HasError() {
		return
	}
	// The credential goes only when it changed (a sensitive one), or when credentials_wo_version did (a write-only
	// one, which Terraform does not keep to compare): the broker keeps the one it has otherwise.
	auth := config.auth()
	sensitiveChanged := plan.auth() != nil && string(plan.auth()) != string(state.auth())
	if auth != nil && (sensitiveChanged || !plan.CredentialsWOVersion.Equal(state.CredentialsWOVersion)) {
		update.Auth = auth
	}
	var view kubernetesView
	if err := r.client.Do(ctx, client.OpUpdateProvider, []string{plan.ID.ValueString()}, update, &view); err != nil {
		failed(&resp.Diagnostics, "update the provider", err)
		return
	}
	plan.read(ctx, view, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, plan)...)
}

func (r *providerResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state clusterModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if err := r.client.Do(ctx, client.OpDeleteProvider, []string{state.ID.ValueString()}, nil, nil); err != nil && !client.IsNotFound(err) {
		failed(&resp.Diagnostics, "remove the provider", err)
	}
}

func (r *providerResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	importID(ctx, req, resp)
}
