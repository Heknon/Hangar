// terraform-provider-islet is the islet/islet Terraform provider.
package main

import (
	"context"
	"flag"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/islet/terraform-provider-islet/internal/provider"
)

// version is set at release with -ldflags "-X main.version=...".
var version = "dev"

func main() {
	var debug bool
	flag.BoolVar(&debug, "debug", false, "run with support for debuggers like delve")
	flag.Parse()
	err := providerserver.Serve(context.Background(), provider.New(version), providerserver.ServeOpts{
		Address: "registry.terraform.io/islet/islet",
		Debug:   debug,
	})
	if err != nil {
		log.Fatal(err)
	}
}
