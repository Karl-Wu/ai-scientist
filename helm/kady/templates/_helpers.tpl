{{- define "kady.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "kady.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "kady.componentLabels" -}}
{{ include "kady.labels" . }}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "kady.selectorLabels" -}}
app.kubernetes.io/name: {{ .name }}
{{- end -}}

{{- define "kady.image" -}}
{{- if contains "@" .repository -}}
{{- .repository -}}
{{- else -}}
{{- required "image.tag is required" .tag | printf "%s:%s" .repository -}}
{{- end -}}
{{- end -}}

{{- define "kady.gatewayConfig" -}}
{{- $databaseUrl := printf "postgresql://%s@%s:%v/%s" (required "database.user is required" .Values.database.user) (required "database.host is required" .Values.database.host) .Values.database.port (required "database.name is required" .Values.database.name) -}}
{{- $oidc := dict "issuer" (required "oidc.issuer is required" .Values.oidc.issuer) "clientId" (required "oidc.clientId is required" .Values.oidc.clientId) "scopes" .Values.oidc.scopes "productCode" .Values.oidc.productCode "environment" .Values.oidc.environment -}}
{{- $config := dict "databaseUrl" $databaseUrl "databaseSchema" .Values.database.schema "host" "0.0.0.0" "port" (int .Values.gateway.port) "publicOrigin" .Values.gateway.publicOrigin "oidc" $oidc "allowedOrigins" .Values.gateway.publicOrigin "allowedHosts" (get (urlParse .Values.gateway.publicOrigin) "hostname") "agentCaFile" "/app/runtime/agent-ca.crt" -}}
{{- $kubernetes := dict "agentCaCertificateFile" "/app/runtime/agent-ca.crt" "agentCaPrivateKeyFile" "/app/runtime/agent-ca.key" -}}
{{- $_ := set $kubernetes "namespace" .Values.agentsNamespace -}}
{{- $_ := set $kubernetes "gatewayNamespace" .Release.Namespace -}}
{{- $_ := set $kubernetes "image" .Values.gateway.initialize.agentImage -}}
{{- $_ := set $kubernetes "storageClass" .Values.gateway.initialize.storageClass -}}
{{- $_ := set $kubernetes "storageSize" .Values.gateway.initialize.storageSize -}}
{{- if .Values.networkPolicy.kubernetesApi.cidr -}}
{{- $_ := set $kubernetes "apiEgressCidr" .Values.networkPolicy.kubernetesApi.cidr -}}
{{- $_ := set $kubernetes "apiEgressPort" (int .Values.networkPolicy.kubernetesApi.port) -}}
{{- end -}}
{{- $_ := set $config "kubernetes" $kubernetes -}}
{{- toPrettyJson $config -}}
{{- end -}}

{{- define "kady.manageRuntimeSecret" -}}
{{- and .Values.gateway.initialize.enabled (not .Values.gateway.runtimeSecret) -}}
{{- end -}}
