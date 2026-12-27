"""Job-owned, loopback-only Lumine2 worker with transient MLX quantization."""
import argparse
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time


def check_memory():
    pressure = int(subprocess.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level']))
    avail = int(re.search(r'(\d+)%',subprocess.check_output(['memory_pressure','-Q'],text=True))[1])
    swap = float(re.search(r'used = ([\d.]+)M',subprocess.check_output(['sysctl','vm.swapusage'],text=True))[1])
    if pressure!=1 or avail<13 or swap>18360 or shutil.disk_usage('.').free<45*2**30:
        raise RuntimeError(f'MC 资源保护 pressure={pressure} free={avail}% swap={swap}MiB')


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument('--port',required=True,type=int)
    cli.add_argument('--preload',action='store_true')
    cli.add_argument('--memory',type=Path)
    args = cli.parse_args()
    sys.path.insert(0,str(Path.home()/'.dsh/team-game/lumine2'))
    import act_server as server
    import mlx.core as mx
    import mlx.nn as nn

    class Last(nn.Module):
        def __init__(self,head):
            super().__init__()
            self.head=head

        def __call__(self,x):
            return self.head(x[:,-1:,:])

    def prepare():
        # Wait without loading weights if another inference is using the memory.
        for attempt in range(16):
            try:
                check_memory()
                break
            except RuntimeError:
                if attempt == 15:
                    raise
                time.sleep(2)
        mx.set_cache_limit(256*2**20)
        mx.set_memory_limit(13*2**30)
        server.load_model()
        lm=server.MODEL.language_model
        for layer in lm.model.layers:
            nn.quantize(layer,bits=4,group_size=64,class_predicate=lambda k,v:
                isinstance(v,nn.Linear) and v.weight.shape[-1]%64==0)
            mx.eval(layer.parameters())
        lm.lm_head=Last(nn.QuantizedLinear.from_linear(lm.lm_head,bits=8,group_size=64))
        server.MODEL.eval()
        mx.eval(server.MODEL.parameters())
        check_memory()
        print('MC 4bit ready',round(mx.get_peak_memory()/2**30,2),'GiB',flush=True)

    server.worker.submit(prepare).result()
    if args.memory:
        import action_memory
        server.worker.submit(action_memory.install,server,args.memory).result()
    server.ThreadingHTTPServer(('127.0.0.1',args.port),server.Handler).serve_forever()


if __name__=='__main__':
    main()
