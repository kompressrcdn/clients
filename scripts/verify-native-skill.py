"""Execute shipped native skill recipes against a loopback upload/status fixture."""
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from subprocess import run
from tempfile import TemporaryDirectory
from threading import Thread
from xml.sax.saxutils import escape
import json
import os
import re
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
RECIPES = ROOT / "skills" / "kompressr" / "references"
FIXTURE = json.loads((ROOT / "contracts" / "fixtures" / "file-lifecycle.json").read_text())
PAYLOAD = b"fixture picture bytes\x00\xff"
READY_URL = FIXTURE["processed"]["cdn_url"]
LANGUAGES = ("go", "java", "dotnet", "php", "ruby")


def run_checked(args, **kwargs):
    run(args, check=True, timeout=90, **kwargs)


def prepare(language, work, original):
    sdk = ROOT / f"sdk-{language}"
    document = (RECIPES / f"sdk-{language}.md").read_text()
    snippets = re.findall(rf"{chr(96) * 3}{'csharp' if language == 'dotnet' else language}\n(.*?)\n{chr(96) * 3}", document, re.S)
    helper, ordinary, passthrough = snippets[1:4] if language == "ruby" else snippets[:3]
    upload = passthrough if original else ordinary.split("\nvar url", 1)[0].split("\n$url", 1)[0].split("\nurl =", 1)[0]
    if language == "go":
        module = "github.com/kompressrcdn/clients/sdk-go"
        version = re.search(r'const Version = "([^"]+)"', (sdk / "types.go").read_text())[1]
        (work / "go.mod").write_text(f"module example.test/recipe\n\ngo 1.24.0\nrequire {module} v{version}\nreplace {module} => {json.dumps(str(sdk))}\n")
        (work / "attachments.go").write_text(helper.replace("package attachments", "package main", 1) + "\n")
        (work / "main.go").write_text("""package main
import ("context"; "errors"; "os"; "time"; kompressr "github.com/kompressrcdn/clients/sdk-go")
func main() {
    ctx := context.Background()
    path := os.Getenv("RECIPE_FILE")
    retries := 0
    files, err := kompressr.New(kompressr.Config{APIKey:"fixture-key", APIBaseURL:os.Getenv("RECIPE_ORIGIN"),
        RequestTimeout:time.Second, MaxReadRetries:&retries})
    if err != nil { panic(err) }
    defer files.CloseIdleConnections()
""" + upload + """
    if err != nil || accepted.ID != 42 { panic("unexpected upload receipt") }
    scenario := os.Getenv("RECIPE_CASE")
    saves := 0
    save := func(id int64) error {
        saves++
        if scenario == "save" && saves == 1 { return errors.New("fixture save failure") }
        if id != 42 { return errors.New("wrong ID") }
        return os.WriteFile(os.Getenv("RECIPE_RECEIPT"), []byte("42"), 0600)
    }
    url, failure := FinishPublicUpload(ctx, files, accepted.ID, save)
    if (failure != nil) != (scenario != "success") { panic("unexpected finish outcome") }
    if failure != nil { url, failure = FinishPublicUpload(ctx, files, accepted.ID, save) }
    if failure != nil || url != os.Getenv("RECIPE_URL") { panic("could not finish original asset") }
}
""")
        run_checked(["go", "build", "-o", work / "recipe", "."], cwd=work)
        return [work / "recipe"]
    if language == "java":
        cp = work / "classpath"
        run_checked(["mvn", "-q", "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:build-classpath",
                     "-DincludeScope=runtime", f"-Dmdep.outputFile={cp}"], cwd=sdk)
        classpath = os.pathsep.join([str(sdk / "target/classes"), cp.read_text().strip()])
        (work / "Attachments.java").write_text(helper)
        (work / "Recipe.java").write_text("""import com.kompressr.KompressrClient;
import com.kompressr.Options;
import java.nio.file.*;
import java.time.Duration;
import java.io.UncheckedIOException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.LongConsumer;
public final class Recipe {
    public static void main(String[] ignored) throws Exception {
        var path = Path.of(System.getenv("RECIPE_FILE"));
        try (var files = KompressrClient.builder("fixture-key").apiBaseUrl(System.getenv("RECIPE_ORIGIN"))
                .requestTimeout(Duration.ofSeconds(1)).maxReadRetries(0).build()) {
""" + upload + """
            if (accepted.id() != 42) throw new AssertionError("unexpected ID");
            var scenario = System.getenv("RECIPE_CASE");
            var saves = new AtomicInteger();
            LongConsumer save = id -> {
                if ("save".equals(scenario) && saves.incrementAndGet() == 1) throw new IllegalStateException("fixture save failure");
                try { Files.writeString(Path.of(System.getenv("RECIPE_RECEIPT")), Long.toString(id)); }
                catch (java.io.IOException error) { throw new UncheckedIOException(error); }
            };
            String url = null;
            RuntimeException failure = null;
            try { url = Attachments.finishPublicUpload(files, accepted.id(), save); }
            catch (RuntimeException error) { failure = error; }
            if ((failure != null) == "success".equals(scenario)) throw new AssertionError("unexpected finish outcome");
            if (failure != null) url = Attachments.finishPublicUpload(files, accepted.id(), save);
            if (!System.getenv("RECIPE_URL").equals(url)) throw new AssertionError("wrong delivery URL");
        }
    }
}
""")
        run_checked(["javac", "--release", "17", "-cp", classpath, "Attachments.java", "Recipe.java"], cwd=work)
        return ["java", "-cp", os.pathsep.join([str(work), classpath]), "Recipe"]
    if language == "dotnet":
        framework = os.environ.get("KOMPRESSR_TEST_FRAMEWORK", "net8.0")
        reference = escape(str(sdk / "src" / "Kompressr.Sdk" / "Kompressr.Sdk.csproj"))
        (work / "Recipe.csproj").write_text(f"""<Project Sdk="Microsoft.NET.Sdk">
<PropertyGroup><TargetFramework>{framework}</TargetFramework><OutputType>Exe</OutputType>
<ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup>
<ItemGroup><ProjectReference Include="{reference}" /></ItemGroup></Project>""")
        (work / "Attachments.cs").write_text(helper)
        (work / "Program.cs").write_text("""using Kompressr.Sdk;
var path = Environment.GetEnvironmentVariable("RECIPE_FILE")!;
var files = new KompressrClient(new ClientOptions {
    ApiKey = "fixture-key", ApiBaseUrl = Environment.GetEnvironmentVariable("RECIPE_ORIGIN")!, RequestTimeout = TimeSpan.FromSeconds(1), MaxReadRetries = 0
});
""" + upload + """
if (accepted.Id != 42) throw new Exception("unexpected ID");
var scenario = Environment.GetEnvironmentVariable("RECIPE_CASE");
var saves = 0;
Task Save(long id) {
    if (scenario == "save" && ++saves == 1) throw new IOException("fixture save failure");
    return File.WriteAllTextAsync(Environment.GetEnvironmentVariable("RECIPE_RECEIPT")!, id.ToString());
}
string? url = null;
Exception? failure = null;
try { url = await Attachments.FinishPublicUploadAsync(files, accepted.Id, Save); }
catch (Exception error) { failure = error; }
if ((failure != null) == (scenario == "success")) throw new Exception("unexpected finish outcome");
if (failure != null) url = await Attachments.FinishPublicUploadAsync(files, accepted.Id, Save);
if (url != Environment.GetEnvironmentVariable("RECIPE_URL")) throw new Exception("wrong delivery URL");
""")
        run_checked(["dotnet", "build", "-v", "q"], cwd=work)
        return ["dotnet", work / "bin" / "Debug" / framework / "Recipe.dll"]
    if language == "php":
        helper = helper.replace("__DIR__ . '/vendor/autoload.php'", "getenv('RECIPE_AUTOLOAD')", 1)
        (work / "recipe.php").write_text(helper + """
$path = getenv('RECIPE_FILE');
$files = new Client(['apiKey'=>'fixture-key', 'apiBaseUrl'=>getenv('RECIPE_ORIGIN'), 'requestTimeoutMs'=>1000, 'maxReadRetries'=>0]);
""" + upload + """
if ($accepted['id'] !== 42) throw new RuntimeException('unexpected ID');
$scenario = getenv('RECIPE_CASE');
$saves = 0;
$save = function (int $id) use (&$saves,$scenario): void {
    if ($scenario === 'save' && ++$saves === 1) throw new RuntimeException('fixture save failure');
    if (file_put_contents(getenv('RECIPE_RECEIPT'), (string) $id) === false) throw new RuntimeException('could not save ID');
};
$failure = null;
try { $url = finishPublicUpload($files, $accepted['id'], $save); }
catch (Throwable $error) { $failure = $error; }
if (($failure !== null) === ($scenario === 'success')) throw new RuntimeException('unexpected finish outcome');
if ($failure !== null) $url = finishPublicUpload($files, $accepted['id'], $save);
if ($url !== getenv('RECIPE_URL')) throw new RuntimeException('wrong delivery URL');
""")
        return ["php", work / "recipe.php"]
    (work / "recipe.rb").write_text(helper + """
path = ENV.fetch('RECIPE_FILE')
files = Kompressr::Client.new(api_key: 'fixture-key', api_base_url: ENV.fetch('RECIPE_ORIGIN'), request_timeout: 1, max_read_retries: 0)
""" + upload + """
raise 'unexpected ID' unless accepted.fetch('id') == 42
scenario = ENV.fetch('RECIPE_CASE')
saves = 0
save = lambda do |id|
  saves += 1
  raise 'fixture save failure' if scenario == 'save' && saves == 1
  File.write(ENV.fetch('RECIPE_RECEIPT'), id.to_s)
end
failed = false
begin
  url = finish_public_upload(files, accepted.fetch('id'), save_asset_id: save)
rescue StandardError
  failed = true
end
raise 'unexpected finish outcome' if failed == (scenario == 'success')
url = finish_public_upload(files, accepted.fetch('id'), save_asset_id: save) if failed
raise 'wrong delivery URL' unless url == ENV.fetch('RECIPE_URL')
""")
    return ["ruby", "-I", sdk / "lib", work / "recipe.rb"]


def check_recipe(command, original, case, work, *, raw_http=False):
    calls = []
    receipt = work / "receipt"
    receipt.unlink(missing_ok=True)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, _format, *_args):
            pass

        def reply(self, status, value):
            body = json.dumps(value).encode()
            self.send_response(status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_POST(self):
            data = self.rfile.read(int(self.headers["Content-Length"]))
            envelope = f'Content-Type: {self.headers["Content-Type"]}\r\n\r\n'.encode() + data
            parts = list(BytesParser(policy=policy.default).parsebytes(envelope).iter_parts())
            names = [part.get_param("name", header="Content-Disposition") for part in parts]
            expected_path = "/api/upload?passthrough=true" if original else "/api/upload"
            if (self.path != expected_path or names != ["visibility", "file"] or
                    parts[-1].get_payload(decode=True) != PAYLOAD or
                    (not raw_http and parts[-1].get_content_type() != "image/png")):
                calls.append("bad upload")
                return self.reply(400, {"success": False})
            calls.append("upload")
            accepted = dict(FIXTURE["accepted"])
            if original:
                accepted.update(status="processed", asset_type="image" if case == "bad-type" else "file",
                                passthrough=case != "bad-mode")
            self.reply(200, {"success": True, "data": accepted})

        def do_GET(self):
            if self.path != "/api/upload/42/status" or not receipt.is_file() or receipt.read_text() != "42":
                calls.append("status before save")
                return self.reply(400, {"success": False})
            first = calls.count("status") == 0
            calls.append("status")
            if case == "denied" and first:
                return self.reply(403, {"success": False, "code": "FIXTURE_DENIED"})
            if case == "timeout" and first:
                time.sleep(2)
            data = dict(FIXTURE["processed"])
            if original:
                data.update(asset_type="file", passthrough=True)
            self.reply(200, {"success": True, "data": data})

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=lambda: server.serve_forever(poll_interval=0.05), daemon=True)
        worker.start()
        try:
            environment = {**os.environ, "RECIPE_ORIGIN": f"http://127.0.0.1:{server.server_port}",
                           "RECIPE_FILE": str(work / "photo.png"), "RECIPE_CASE": case,
                           "RECIPE_RECEIPT": str(receipt), "RECIPE_URL": READY_URL,
                           "RECIPE_AUTOLOAD": str(ROOT / "sdk-php/vendor/autoload.php")}
            if raw_http:
                environment.update(KOMPRESSR_API_KEY="fixture-key", KOMPRESSR_RECEIPT_DIR=str(work))
                upload, confirm = command
                upload = upload.replace("https://uploads.kompressr.com", environment["RECIPE_ORIGIN"])
                run_checked(["sh", "-c", upload], cwd=work, env=environment)
                result = run(["sh", "-c", confirm], cwd=work, env=environment, timeout=15)
                assert (result.returncode == 0) == (case == "success")
                assert json.loads((work / "accepted.json").read_text())["data"]["asset_id"] == 42
            else:
                run_checked(command, cwd=work, env=environment)
        finally:
            server.shutdown()
            worker.join()
    expected = ["upload", "status"] + (["status"] if case in {"denied", "timeout"} else [])
    if raw_http:
        expected = ["upload"]
    if calls != expected:
        raise AssertionError(f"{case} expected {expected}, observed {calls}")


def main(language):
    if language == "http":
        section = (RECIPES / "http-api.md").read_text().split("### Upload without optimization", 1)[1].split("## 2.", 1)[0]
        commands = re.findall(rf"{chr(96) * 3}sh\n(.*?)\n{chr(96) * 3}", section, re.S)
        with TemporaryDirectory(prefix="kompressr-http-recipe-") as folder:
            work = Path(folder)
            (work / "archive.zip").write_bytes(PAYLOAD)
            for case in ("success", "bad-mode", "bad-type"):
                check_recipe(commands, True, case, work, raw_http=True)
        print("HTTP: three shipped upload and confirmation cases passed.")
        return
    if language not in LANGUAGES:
        raise SystemExit("Select a native skill recipe.")
    for original in (False, True):
        with TemporaryDirectory(prefix="kompressr-recipe-") as folder:
            work = Path(folder)
            (work / "photo.png").write_bytes(PAYLOAD)
            command = prepare(language, work, original)
            for case in ("success", "save", "denied", "timeout"):
                check_recipe(command, original, case, work)
    print(f"{language}: eight shipped skill recipe cases passed with local HTTP fixtures.")


if __name__ == "__main__":
    main(sys.argv[1])
